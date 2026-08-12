import asyncio
import base64
import binascii
import hashlib
import json
import logging
import os
import random
import time
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Annotated, Awaitable, Callable

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from app import auth, db
from app.discovery_reference import DISCOVERY_INTERVIEW_GUIDE

APP_DIR = Path(__file__).resolve().parent
BACKEND_DIR = APP_DIR.parent

load_dotenv(BACKEND_DIR / ".env")
load_dotenv(APP_DIR / ".env", override=True)

OPENAI_API_KEY = os.getenv("OPENAI_API_KEY", "")
REALTIME_MODEL = os.getenv("OPENAI_REALTIME_MODEL", "gpt-realtime-2")
REALTIME_VOICE = os.getenv("OPENAI_REALTIME_VOICE", "marin")
INTERVIEW_MODEL = os.getenv("OPENAI_INTERVIEW_MODEL", "gpt-4o-mini")
VISION_MODEL = os.getenv("OPENAI_VISION_MODEL", "gpt-4.1-mini")
FRONTEND_ORIGIN = os.getenv("FRONTEND_ORIGIN", "http://localhost:3000")
# Phase 6. When unset, session/persistence endpoints 503 (same pattern as a
# missing OPENAI_API_KEY) but the rest of the app — including the realtime
# proxy in its pre-Phase-6 anonymous mode — keeps working, so local dev
# without a Postgres instance is still possible.
DATABASE_URL = db.DATABASE_URL

# ── Phase 8: structured logging ──────────────────────────────────────
# Every line is one JSON object (pre-serialized here, not via logging's
# `extra=` mechanism — several obvious field names like "message" collide
# with reserved LogRecord attributes, so building the dict ourselves and
# logging the finished JSON string sidesteps that entirely). session_id is
# always present, even if empty, so log lines are greppable/filterable by
# session uniformly.
logging.basicConfig(level=logging.INFO, format="%(message)s")
_log = logging.getLogger("interview")


def log_event(event: str, session_id: str = "", **fields) -> None:
    _log.info(json.dumps({"event": event, "session_id": session_id, **fields}, default=str))


# ── Phase 8: shared HTTP client + retry with jitter ──────────────────
# Hoisted to module level with connection limits, instead of a new
# httpx.AsyncClient() per request (what every endpoint below did before
# this phase) — that reused connections across requests instead of paying
# a fresh TCP+TLS handshake on every OpenAI call.
HTTP_CLIENT = httpx.AsyncClient(
    timeout=30.0,
    limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
)

RETRYABLE_STATUS_CODES = {429, 500, 502, 503, 504}


async def call_with_retry(
    request_fn: Callable[[], Awaitable[httpx.Response]],
    max_retries: int = 3,
    base_delay_seconds: float = 0.5,
) -> httpx.Response:
    """Retries only on 429 and 5xx — anything else (400, 401, 404, ...) is
    the caller's own mistake and retrying it won't help. Exponential
    backoff **with jitter**: without the random component, every client
    hitting the same rate limit or outage retries on the same schedule and
    the retries themselves recreate the spike that caused the failures."""
    response: httpx.Response | None = None
    for attempt in range(max_retries + 1):
        response = await request_fn()
        if response.status_code not in RETRYABLE_STATUS_CODES:
            return response
        if attempt == max_retries:
            break
        delay = base_delay_seconds * (2**attempt) + random.uniform(0, base_delay_seconds)
        log_event(
            "http_retry",
            attempt=attempt + 1,
            max_retries=max_retries,
            status_code=response.status_code,
            delay_seconds=round(delay, 2),
        )
        await asyncio.sleep(delay)
    assert response is not None
    return response


@asynccontextmanager
async def lifespan(app: FastAPI):
    if DATABASE_URL:
        await db.run_migrations()
    yield
    await HTTP_CLIENT.aclose()
    if DATABASE_URL:
        await db.close_pool()


app = FastAPI(title="AI Interview Backend", version="0.1.0", lifespan=lifespan)

# Phase 2: Realtime function-calling tools. Placement (top-level "tools" /
# "tool_choice" keys alongside "instructions" and "audio" in the session
# object) verified against the current session.update schema in the OpenAI
# Realtime docs — the session object POSTed to create a call uses the same
# shape as session.update's "session" field.
INTERVIEW_TOOLS = [
    {
        "type": "function",
        "name": "describe_visual_source",
        "description": (
            "Describe what is currently visible on the candidate's camera or "
            "shared screen. Call this only when the candidate directly asks "
            "what you can see (for example 'can you see me' or 'what's on my "
            "screen'). Never call it unprompted or to check on the candidate "
            "yourself."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "source": {
                    "type": "string",
                    "enum": ["camera", "screen"],
                    "description": "Which visual feed to describe.",
                },
            },
            "required": ["source"],
        },
    },
    {
        "type": "function",
        "name": "record_answer_assessment",
        "description": (
            "Record a brief assessment of the candidate's most recent answer. "
            "Call this immediately after the candidate finishes answering a "
            "discovery topic, before you ask the next question."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "topic": {
                    "type": "string",
                    "description": "The discovery topic the question covered.",
                },
                "coverage": {
                    "type": "string",
                    "enum": ["strong", "partial", "weak", "declined"],
                    "description": "How well the candidate's answer covered the topic.",
                },
                "follow_up_needed": {
                    "type": "boolean",
                    "description": "Whether this topic needs a human follow-up during review.",
                },
                "note": {
                    "type": "string",
                    "description": "One sentence of concrete evidence from the answer.",
                },
            },
            "required": ["topic", "coverage", "follow_up_needed"],
        },
    },
    {
        "type": "function",
        "name": "end_interview",
        "description": (
            "End the interview. Call this once the discovery topics are "
            "covered, if the candidate asks to stop, or after three "
            "consecutive declined answers."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "reason": {
                    "type": "string",
                    "enum": ["topics_complete", "candidate_requested", "repeated_decline"],
                    "description": "Why the interview is ending.",
                },
            },
            "required": ["reason"],
        },
    },
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=[FRONTEND_ORIGIN, "http://127.0.0.1:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, str | bool]:
    return {
        "status": "ok",
        "openai_configured": bool(OPENAI_API_KEY),
        "database_configured": bool(DATABASE_URL),
        "model": REALTIME_MODEL,
        "interview_model": INTERVIEW_MODEL,
        "vision_model": VISION_MODEL,
    }


class AnswerAssessment(BaseModel):
    """Mirrors the record_answer_assessment tool payload (Phase 2). Shared
    by ReportRequest (assessments passed through at finishInterview) and
    SessionDetail (assessments persisted to Postgres, Phase 6)."""

    topic: str = ""
    coverage: str = ""
    follow_up_needed: bool = False
    note: str = ""


# ── Phase 6: sessions, persisted in Postgres ────────────────────────────

class CreateSessionRequest(BaseModel):
    candidate_name: str = Field(max_length=120)
    role: str = Field(default="Discovery Intake", max_length=120)
    template: str = Field(default="Discovery Intake", max_length=120)
    duration_minutes: int = Field(default=30, ge=5, le=180)
    max_questions: int = Field(default=8, ge=1, le=30)


class CreateSessionResponse(BaseModel):
    id: str
    token: str
    link: str
    expires_at: str


def require_database() -> None:
    if not DATABASE_URL:
        raise HTTPException(status_code=503, detail="DATABASE_URL is not configured on the backend.")


@app.post("/api/sessions", response_model=CreateSessionResponse)
async def create_session(body: CreateSessionRequest) -> CreateSessionResponse:
    require_database()
    session_id = str(uuid.uuid4())
    expires_at = datetime.now(timezone.utc) + timedelta(hours=auth.INTERVIEW_LINK_TTL_HOURS)
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        await conn.execute(
            """
            INSERT INTO sessions
                (id, candidate_name, role, template, duration_minutes, max_questions, expires_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            """,
            session_id,
            body.candidate_name.strip(),
            body.role.strip(),
            body.template.strip(),
            body.duration_minutes,
            body.max_questions,
            expires_at,
        )
    token = auth.mint_interview_token(session_id, expires_at)
    link = f"{FRONTEND_ORIGIN}/?token={token}"
    log_event("session_created", session_id=session_id, duration_minutes=body.duration_minutes)
    return CreateSessionResponse(id=session_id, token=token, link=link, expires_at=expires_at.isoformat())


class ResolveSessionRequest(BaseModel):
    token: str


class ResolveSessionResponse(BaseModel):
    id: str
    candidate_name: str
    role: str
    template: str
    duration_minutes: int
    max_questions: int
    status: str


@app.post("/api/sessions/resolve", response_model=ResolveSessionResponse)
async def resolve_session(body: ResolveSessionRequest) -> ResolveSessionResponse:
    require_database()
    session_id = auth.verify_interview_token(body.token)
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM sessions WHERE id = $1", session_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Interview session not found.")
        # The JWT's own exp claim already rejects a token past expires_at
        # (verify_interview_token above), but a session can also expire
        # while its status is still "created" if the link was never opened —
        # reflect that in status rather than only in the token check.
        if row["status"] == "created" and row["expires_at"] < datetime.now(timezone.utc):
            await conn.execute("UPDATE sessions SET status = 'expired' WHERE id = $1", session_id)
            log_event("session_resolve_failed", session_id=session_id, reason="expired")
            raise HTTPException(status_code=401, detail="This interview link has expired.")
        if row["status"] in ("completed", "locked", "expired"):
            log_event("session_resolve_failed", session_id=session_id, reason=row["status"])
            raise HTTPException(status_code=409, detail=f"This interview session is already {row['status']}.")
    log_event("session_resolved", session_id=session_id, status=row["status"])
    return ResolveSessionResponse(
        id=str(row["id"]),
        candidate_name=row["candidate_name"],
        role=row["role"],
        template=row["template"],
        duration_minutes=row["duration_minutes"],
        max_questions=row["max_questions"],
        status=row["status"],
    )


class UpdateSessionStatusRequest(BaseModel):
    token: str
    status: str = Field(pattern="^(in_progress|completed|locked)$")


@app.post("/api/sessions/{session_id}/status")
async def update_session_status(session_id: str, body: UpdateSessionStatusRequest) -> dict[str, str]:
    require_database()
    token_session_id = auth.verify_interview_token(body.token)
    if token_session_id != session_id:
        raise HTTPException(status_code=403, detail="Token does not match this session.")
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        if body.status == "in_progress":
            await conn.execute(
                "UPDATE sessions SET status = 'in_progress', started_at = COALESCE(started_at, now()) "
                "WHERE id = $1",
                session_id,
            )
        else:
            await conn.execute(
                "UPDATE sessions SET status = $2, completed_at = now() WHERE id = $1",
                session_id,
                body.status,
            )
    return {"status": "ok"}


class SessionSummary(BaseModel):
    id: str
    candidate_name: str
    role: str
    template: str
    duration_minutes: int
    max_questions: int
    status: str
    created_at: str
    started_at: str | None
    completed_at: str | None


@app.get("/api/sessions", response_model=list[SessionSummary])
async def list_sessions() -> list[SessionSummary]:
    # No admin auth in this prototype — see README "Known limitations".
    require_database()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        rows = await conn.fetch("SELECT * FROM sessions ORDER BY created_at DESC LIMIT 200")
    return [
        SessionSummary(
            id=str(row["id"]),
            candidate_name=row["candidate_name"],
            role=row["role"],
            template=row["template"],
            duration_minutes=row["duration_minutes"],
            max_questions=row["max_questions"],
            status=row["status"],
            created_at=row["created_at"].isoformat(),
            started_at=row["started_at"].isoformat() if row["started_at"] else None,
            completed_at=row["completed_at"].isoformat() if row["completed_at"] else None,
        )
        for row in rows
    ]


class SessionDetail(SessionSummary):
    integrity_events: list[str]
    assessments: list[AnswerAssessment]
    latency: dict


@app.get("/api/sessions/{session_id}", response_model=SessionDetail)
async def get_session_detail(session_id: str) -> SessionDetail:
    require_database()
    pool = await db.get_pool()
    async with pool.acquire() as conn:
        row = await conn.fetchrow("SELECT * FROM sessions WHERE id = $1", session_id)
        if row is None:
            raise HTTPException(status_code=404, detail="Interview session not found.")
        integrity_rows = await conn.fetch(
            "SELECT message FROM integrity_events WHERE session_id = $1 ORDER BY at DESC LIMIT 50",
            session_id,
        )
        assessment_rows = await conn.fetch(
            "SELECT topic, coverage, follow_up_needed, note FROM assessments "
            "WHERE session_id = $1 ORDER BY at ASC",
            session_id,
        )
    return SessionDetail(
        id=str(row["id"]),
        candidate_name=row["candidate_name"],
        role=row["role"],
        template=row["template"],
        duration_minutes=row["duration_minutes"],
        max_questions=row["max_questions"],
        status=row["status"],
        created_at=row["created_at"].isoformat(),
        started_at=row["started_at"].isoformat() if row["started_at"] else None,
        completed_at=row["completed_at"].isoformat() if row["completed_at"] else None,
        integrity_events=[r["message"] for r in integrity_rows],
        assessments=[AnswerAssessment(**dict(r)) for r in assessment_rows],
        latency=SESSION_METRICS.get(session_id, {}),
    )


# ── Phase 4 (extended in Phase 6 to also persist raw per-turn rows) ─────

class TurnMetricEntry(BaseModel):
    turn_index: int
    candidate_speech_ended_at: float  # ms since page load (performance.now()); stored as an offset, not wall-clock
    first_agent_audio_at: float | None = None
    tool_name: str | None = None
    tool_ms: float | None = None


class SessionMetricsRequest(BaseModel):
    session_id: str = Field(default="", max_length=120)
    turns: int = 0
    p50: float = 0
    p95: float = 0
    worst: float = 0
    tool_turns: int = 0
    avg_tool_ms: float = 0
    router_hit_rate: float = 0
    turn_details: list[TurnMetricEntry] = Field(default_factory=list)


# Phase 4: in-memory latency aggregate store, keyed by session_id. The raw
# per-turn rows (turn_details) additionally get persisted to Postgres below
# when DATABASE_URL is configured; this dict stays as the fast path the
# admin dashboard and get_session_detail() read the aggregate from, since
# p50/p95/etc. are not in the sessions table migration.
SESSION_METRICS: dict[str, dict] = {}


@app.post("/api/session/metrics")
async def record_session_metrics(body: SessionMetricsRequest) -> dict[str, str]:
    if body.session_id:
        SESSION_METRICS[body.session_id] = body.model_dump(exclude={"turn_details"})
        if DATABASE_URL and body.turn_details:
            now = datetime.now(timezone.utc)
            pool = await db.get_pool()
            async with pool.acquire() as conn:
                async with conn.transaction():
                    for turn in body.turn_details:
                        # candidate_speech_ended_at/first_agent_audio_at arrive as
                        # performance.now() milliseconds (relative to page load),
                        # not wall-clock time. Anchoring them to "now" on arrival
                        # keeps the column a real TIMESTAMPTZ without requiring the
                        # frontend to reconcile monotonic-clock offsets against
                        # Date.now() itself, at the cost of turn-to-turn relative
                        # ordering only being approximate to network/request timing.
                        await conn.execute(
                            """
                            INSERT INTO turn_metrics
                                (session_id, turn_index, candidate_speech_ended_at,
                                 first_agent_audio_at, tool_name, tool_ms, at)
                            VALUES ($1, $2, $3, $4, $5, $6, $7)
                            """,
                            body.session_id,
                            turn.turn_index,
                            now,
                            now if turn.first_agent_audio_at is not None else None,
                            turn.tool_name,
                            int(turn.tool_ms) if turn.tool_ms is not None else None,
                            now,
                        )
    return {"status": "ok"}


@app.get("/api/session/metrics/{session_id}")
async def get_session_metrics(session_id: str) -> dict:
    return SESSION_METRICS.get(session_id, {})


class ReportRequest(BaseModel):
    candidate_name: str = Field(default="", max_length=120)
    role: str = Field(default="", max_length=120)
    transcript: list[dict[str, str]] = Field(default_factory=list)
    integrity_warnings: list[str] = Field(default_factory=list)
    # Phase 2: assessments recorded live by the model's record_answer_assessment
    # tool calls during the interview, passed through by the frontend.
    assessments: list[AnswerAssessment] = Field(default_factory=list)
    # Phase 6: when set and DATABASE_URL is configured, the transcript,
    # integrity warnings, and assessments below are persisted to Postgres
    # under this session, and the session is marked completed.
    session_id: str = Field(default="", max_length=120)


class VisionRequest(BaseModel):
    image_data_url: str = Field(max_length=1_200_000)
    source: str = Field(default="camera", max_length=30)
    # Phase 8: rate-limiting key. Optional so a caller with no session
    # context still works, just shares one "anonymous" bucket with every
    # other caller that also sent no session_id.
    session_id: str = Field(default="", max_length=120)


class VisionResponse(BaseModel):
    description: str


# Phase 8: per-session rate limiting on /api/vision/describe. The vision
# monitor alone polls roughly every 5-6.5s per live session (Phase 1's
# pre-warm intervals), so a legitimate session makes ~10-12 calls/minute;
# this allows a comfortable multiple of that before rejecting with 429.
# In-memory sliding window, not persisted — acceptable for a single-process
# prototype; a multi-worker deployment would need this in Postgres or Redis
# instead, same caveat as the Phase 4 SESSION_METRICS dict.
VISION_RATE_LIMIT_MAX = 30
VISION_RATE_LIMIT_WINDOW_SECONDS = 60.0
_vision_request_times: dict[str, list[float]] = {}


def check_vision_rate_limit(session_key: str) -> None:
    now = time.monotonic()
    window_start = now - VISION_RATE_LIMIT_WINDOW_SECONDS
    recent = [t for t in _vision_request_times.get(session_key, []) if t > window_start]
    if len(recent) >= VISION_RATE_LIMIT_MAX:
        raise HTTPException(
            status_code=429,
            detail="Too many vision requests for this session. Please slow down.",
        )
    recent.append(now)
    _vision_request_times[session_key] = recent


def image_dimensions_from_data_url(data_url: str) -> tuple[int, int] | None:
    try:
        _, encoded = data_url.split(",", 1)
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        return None

    if raw.startswith(b"\x89PNG\r\n\x1a\n") and len(raw) >= 24:
        return int.from_bytes(raw[16:20], "big"), int.from_bytes(raw[20:24], "big")

    if raw.startswith(b"\xff\xd8"):
        index = 2
        while index + 9 < len(raw):
            if raw[index] != 0xFF:
                index += 1
                continue
            marker = raw[index + 1]
            index += 2
            if marker in {0x01, *range(0xD0, 0xD9)}:
                continue
            if index + 2 > len(raw):
                return None
            segment_length = int.from_bytes(raw[index : index + 2], "big")
            if segment_length < 2 or index + segment_length > len(raw):
                return None
            if marker in {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}:
                height = int.from_bytes(raw[index + 3 : index + 5], "big")
                width = int.from_bytes(raw[index + 5 : index + 7], "big")
                return width, height
            index += segment_length

    return None


class AnswerEvaluation(BaseModel):
    question: str
    candidate_answer: str
    expected_answer: str
    correctness_score: int
    completeness_score: int
    technical_accuracy: int
    feedback: str


class InterviewReport(BaseModel):
    summary: str
    strengths: list[str]
    weaknesses: list[str]
    communication_rating: int
    technical_depth: int
    integrity_risk: str
    cheating_flags: list[str]
    answer_evaluations: list[AnswerEvaluation]
    overall_recommendation: str


def interviewer_instructions(role: str) -> str:
    return (
        "You are a calm, professional interviewer conducting a user-style interview about project discovery and delivery readiness. "
        "Your source material is hidden. Never mention a skill, prompt, uploaded document, rubric, or question bank. "
        "Do not sound like you are reading questions from a file. Keep the conversation natural and human. "
        "Interview flow: first greet the candidate by name if available, ask a short comfort or audio check question, "
        "briefly explain that you will discuss a few realistic project situations, ask if they are ready, and only then begin the assessment topics. "
        "After the opening, ask ONLY about the hidden topics below, or ask a narrow clarification of the immediately previous answer. "
        "Ask scenario-based questions. Do not ask direct textbook questions. Never start an assessment question with "
        "'At the start', 'Why is', 'What should', 'Name', or 'Which categories'. "
        "Do not run discovery on the candidate as if they are a client. "
        "If the candidate asks a short side question, answer briefly and then return to the interview. "
        "If they ask whether you can see their desktop, say this interview uses camera and microphone only, "
        "and you can only use the live conversation. "
        "Do not ask coding, resume, HR, frontend, backend, QA, DevOps, personal background, or generic company questions. "
        "Ask exactly one clear question at a time. Do not reveal scoring, monitoring signals, or implementation details.\n\n"
        f"{DISCOVERY_INTERVIEW_GUIDE}"
    )


async def create_json_report(instructions: str, prompt: str) -> dict:
    if not OPENAI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="OPENAI_API_KEY is not configured on the backend.",
        )

    payload = {
        "model": INTERVIEW_MODEL,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": instructions},
            {"role": "user", "content": prompt},
        ],
        "temperature": 0.2,
        "max_tokens": 2200,
    }

    response = await call_with_retry(
        lambda: HTTP_CLIENT.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=35.0,
        )
    )

    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail=response.text)

    content = response.json()["choices"][0]["message"]["content"]
    return json.loads(content)


def fallback_report(body: ReportRequest) -> InterviewReport:
    candidate_answers = [
        item.get("text", "")
        for item in body.transcript
        if item.get("speaker") == "Candidate"
    ]
    words = " ".join(candidate_answers).split()
    depth = 7 if len(words) > 140 else 5 if len(words) > 60 else 3
    communication = 7 if len(candidate_answers) >= 3 else 5 if candidate_answers else 2
    risk = "High" if len(body.integrity_warnings) >= 3 else "Medium" if body.integrity_warnings else "Low"
    evaluations: list[AnswerEvaluation] = []
    last_question = ""
    for item in body.transcript:
      speaker = item.get("speaker")
      text = item.get("text", "")
      if speaker == "AI":
          last_question = text
      elif speaker == "Candidate" and last_question:
          evaluations.append(
              AnswerEvaluation(
                  question=last_question,
                  candidate_answer=text,
                expected_answer=(
                      "A strong answer should directly address the discovery question, explain why the "
                      "topic matters, identify the delivery risk being reduced, and describe a practical "
                      "next step."
                  ),
                  correctness_score=min(10, max(4, depth + (1 if len(text.split()) > 25 else 0))),
                  completeness_score=min(10, max(4, communication + (1 if len(text.split()) > 35 else 0))),
                  technical_accuracy=min(10, max(4, depth)),
                  feedback=(
                      "The answer is relevant but should be reviewed for exact technical depth. "
                      "Stronger answers include specific decisions, alternatives considered, and outcomes."
                  ),
              )
          )
    return InterviewReport(
        summary=f"{body.candidate_name or 'The candidate'} completed a {body.role or 'role'} interview round.",
        strengths=["Participated in the interview flow", "Provided role-related answers"],
        weaknesses=["Needs deeper review by a human interviewer", "Some answers may need follow-up evidence"],
        communication_rating=communication,
        technical_depth=depth,
        integrity_risk=risk,
        cheating_flags=body.integrity_warnings,
        answer_evaluations=evaluations,
        overall_recommendation="Manual Review",
    )


@app.post("/api/interview/report", response_model=InterviewReport)
async def generate_report(body: ReportRequest) -> InterviewReport:
    transcript_text = "\n".join(
        f"{item.get('speaker', 'Unknown')}: {item.get('text', '')}"
        for item in body.transcript[-40:]
    )
    flags = "\n".join(body.integrity_warnings) or "No integrity flags recorded."
    instructions = (
        "You are an evaluator for an internal structured discovery intake interview. "
        "Return only valid JSON with keys: "
        "summary, strengths, weaknesses, communication_rating, technical_depth, "
        "integrity_risk, cheating_flags, answer_evaluations, overall_recommendation. "
        "Ratings are integers from 1 to 10. integrity_risk must be Low, Medium, or High. "
        "overall_recommendation must be Strong, Maybe, Weak, or Manual Review. "
        "answer_evaluations must be an array with one item per candidate answer. "
        "Each item must include question, candidate_answer, expected_answer, "
        "correctness_score, completeness_score, technical_accuracy, and feedback. "
        "expected_answer should explain what a strong answer should have covered according "
        "to the hidden discovery intake framework. Do not mention skill documents or prompts. "
        "If live assessments are provided, treat them as primary evidence — they were recorded "
        "by the interviewer in real time, immediately after each answer. Use the transcript as "
        "supporting detail and to fill in evaluations for any answer that has no assessment."
    )
    assessments_text = (
        "\n".join(
            f"- topic: {item.topic}; coverage: {item.coverage}; "
            f"follow_up_needed: {item.follow_up_needed}; note: {item.note}"
            for item in body.assessments
        )
        or "No live assessments were recorded."
    )
    prompt = (
        f"Candidate: {body.candidate_name}\nRole: {body.role}\n\n"
        f"Live assessments (primary evidence):\n{assessments_text}\n\n"
        f"Transcript:\n{transcript_text}\n\nIntegrity flags:\n{flags}"
    )
    try:
        data = await create_json_report(instructions, prompt)
        report = InterviewReport(**data)
        log_event("report_generated", session_id=body.session_id, fallback_used=False)
    except Exception as exc:
        report = fallback_report(body)
        log_event("report_generated", session_id=body.session_id, fallback_used=True, error=str(exc))

    if DATABASE_URL and body.session_id:
        await persist_report_data(body)

    return report


async def persist_report_data(body: ReportRequest) -> None:
    """Phase 6: bulk-persist the transcript/integrity/assessment data the
    frontend already sends at finishInterview() into their Postgres tables,
    and mark the session completed. Best-effort — a persistence failure
    here must not turn a successfully generated report into a 500 for the
    candidate, so callers should not let this raise past them uncaught."""
    try:
        pool = await db.get_pool()
        async with pool.acquire() as conn:
            async with conn.transaction():
                for item in body.transcript:
                    speaker = item.get("speaker", "")
                    if speaker not in ("AI", "Candidate", "System"):
                        continue
                    await conn.execute(
                        "INSERT INTO transcript_lines (session_id, speaker, text) VALUES ($1, $2, $3)",
                        body.session_id,
                        speaker,
                        item.get("text", ""),
                    )
                for message in body.integrity_warnings:
                    await conn.execute(
                        "INSERT INTO integrity_events (session_id, message) VALUES ($1, $2)",
                        body.session_id,
                        message,
                    )
                valid_coverage = {"strong", "partial", "weak", "declined"}
                for item in body.assessments:
                    # AnswerAssessment.coverage isn't enum-validated at the
                    # Pydantic layer (it mirrors whatever the model's tool
                    # call sent). The assessments.coverage CHECK constraint
                    # is strict, and one bad value inside this transaction
                    # would otherwise roll back everything else being
                    # persisted here — clamp instead of trusting it.
                    coverage = item.coverage if item.coverage in valid_coverage else "weak"
                    await conn.execute(
                        """
                        INSERT INTO assessments (session_id, topic, coverage, follow_up_needed, note)
                        VALUES ($1, $2, $3, $4, $5)
                        """,
                        body.session_id,
                        item.topic,
                        coverage,
                        item.follow_up_needed,
                        item.note,
                    )
                await conn.execute(
                    "UPDATE sessions SET status = 'completed', completed_at = now() "
                    "WHERE id = $1 AND status != 'locked'",
                    body.session_id,
                )
    except Exception as exc:
        # Deliberately swallowed past the caller: see docstring. Logged
        # (Phase 8) rather than going fully silent.
        log_event("persist_report_failed", session_id=body.session_id, error=str(exc))


@app.post("/api/vision/describe", response_model=VisionResponse)
async def describe_vision_frame(body: VisionRequest) -> VisionResponse:
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OPENAI_API_KEY is not configured on the backend.")
    check_vision_rate_limit(body.session_id or "anonymous")
    if not body.image_data_url.startswith("data:image/"):
        raise HTTPException(status_code=400, detail="Expected an image data URL.")

    dimensions = image_dimensions_from_data_url(body.image_data_url)
    if dimensions is None:
        raise HTTPException(status_code=400, detail="Could not read image dimensions.")
    width, height = dimensions
    if width < 64 or height < 64 or width * height < 4096:
        return VisionResponse(description="I cannot see enough visual detail to describe it.")

    source = "screen" if body.source.lower().startswith("screen") else "camera"
    prompt = (
        "Describe only what is plainly visible in this single frame. "
        "Do not infer, imagine, or fill in missing details. "
        "If the frame is blank, tiny, dark, blurred, blocked, or unclear, say exactly: "
        "'I cannot see enough visual detail to describe it.' "
        "Avoid identities, private data, and intent. "
        f"The image source is {source}. Use one sentence under 24 words."
    )
    payload = {
        "model": VISION_MODEL,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": body.image_data_url, "detail": "low"}},
                ],
            }
        ],
        "max_tokens": 80,
        "temperature": 0,
    }

    response = await call_with_retry(
        lambda: HTTP_CLIENT.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=12.0,
        )
    )

    if response.status_code >= 400:
        log_event("vision_describe_failed", session_id=body.session_id, status_code=response.status_code)
        raise HTTPException(status_code=response.status_code, detail=response.text)
    description = response.json()["choices"][0]["message"]["content"].strip()
    log_event("vision_describe", session_id=body.session_id, source=source)
    return VisionResponse(description=description)


def safety_identifier(candidate_id: str | None) -> str:
    raw = candidate_id or "anonymous-candidate"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def session_config() -> dict:
    return {
        "type": "realtime",
        "model": REALTIME_MODEL,
        "instructions": (
            "You are a live voice interviewer conducting a natural user-style interview about project discovery and delivery readiness. "
            "Your source material is hidden. Never mention a skill, uploaded document, prompt, rubric, or question bank. "
            "Use audio as the primary interface. Keep the conversation natural and do not read long paragraphs. "
            "Start with two short sentences: greet the candidate, confirm they can hear you, and say you will ask a few brief workplace questions. "
            "Then ask if they are ready. Do not ask the first assessment question until the candidate says they are ready. "
            "Ask exactly one concise question at a time and wait for the candidate's answer. "
            "Ask ONLY from the hidden topics below, but phrase assessment questions as realistic workplace situations. "
            "You drive your own question sequence: pick the next unused topic from the hidden framework "
            "yourself each turn — there is no external question list feeding you questions. "
            "Do not ask direct textbook questions. Never start an assessment question with 'At the start', 'Why is', "
            "'What should', 'Name', or 'Which categories'. Do not run discovery on the candidate as if they are a client. "
            "If the candidate asks a short side question, answer briefly and then return to the interview. "
            "If asked whether you can see their desktop, say this interview uses camera and microphone only, "
            "and you can only use the live conversation. "
            "Do not ask coding, resume, HR, frontend, backend, QA, DevOps, personal background, or generic company questions. "
            "Never invent a candidate answer. If you did not clearly hear an answer, ask the candidate to repeat it. "
            "Do not move to the next topic until the candidate has given a clear spoken answer to the current question. "
            "If the candidate says they do not know, are not sure, have no idea, or cannot answer, do not repeat or rephrase the same question. "
            "Briefly acknowledge it and move to a clearly different topic. Never ask the same question twice, and never "
            "re-ask a question the candidate already declined to answer. "
            "Ask at most one clarification for any topic; after that, move on. "
            "Listen to the candidate's spoken answer, ask a focused follow-up if vague, otherwise move to the next discovery topic. "
            "Do not reveal scoring or monitoring signals. Keep each spoken turn under 22 words.\n\n"
            "Tool use: call record_answer_assessment immediately after the candidate finishes answering a "
            "topic, before you ask the next question — this is how their answers get scored, so do not skip it. "
            "Call describe_visual_source only when the candidate directly asks what you can see; never call it "
            "unprompted. Call end_interview once topics are covered, if the candidate asks to stop, or after three "
            "consecutive declined answers.\n\n"
            "The candidate may switch between English and Hindi mid-sentence. Technical and product terms are "
            "usually spoken in English even in an otherwise Hindi sentence. Reply in whatever mix of English and "
            "Hindi the candidate used — do not ask them to switch languages or apologize for the mix.\n\n"
            f"{DISCOVERY_INTERVIEW_GUIDE}"
        ),
        "tools": INTERVIEW_TOOLS,
        "tool_choice": "auto",
        "audio": {
            "input": {
                "transcription": {
                    "model": "gpt-4o-transcribe",
                    # No "language" pin (Phase 5). Pinning transcription to a
                    # single language mangles code-switched Hinglish right at
                    # the switch point — the transcriber tries to force the
                    # Hindi segment through an English-only model, or vice
                    # versa. This is a bug fix, not a feature: the interview
                    # is meant to work for candidates who naturally mix
                    # English and Hindi, not just English speakers.
                },
                "turn_detection": {
                    "type": "server_vad",
                    "threshold": 0.45,
                    "prefix_padding_ms": 300,
                    "silence_duration_ms": 650,
                    "create_response": False,
                    "interrupt_response": False,
                },
            },
            "output": {
                "voice": REALTIME_VOICE,
            },
        },
    }


@app.post("/api/realtime/session")
async def create_realtime_session(
    request: Request,
    x_candidate_id: Annotated[str | None, Header()] = None,
    x_interview_token: Annotated[str | None, Header()] = None,
) -> Response:
    if not OPENAI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="OPENAI_API_KEY is not configured on the backend.",
        )

    # Phase 6: gate on a valid, active-session token when Postgres is
    # configured. Falls back to the pre-Phase-6 anonymous X-Candidate-Id
    # behavior when it is not, so local dev without Postgres still works —
    # but in that mode there is no server-side session to gate against, so
    # the caller is trusted the same way it always was.
    candidate_identity = x_candidate_id
    if DATABASE_URL:
        if not x_interview_token:
            raise HTTPException(status_code=401, detail="Missing interview token.")
        session_id = auth.verify_interview_token(x_interview_token)
        pool = await db.get_pool()
        async with pool.acquire() as conn:
            row = await conn.fetchrow("SELECT status FROM sessions WHERE id = $1", session_id)
            if row is None:
                raise HTTPException(status_code=404, detail="Interview session not found.")
            if row["status"] not in ("created", "in_progress"):
                raise HTTPException(status_code=409, detail=f"Interview session is already {row['status']}.")
            if row["status"] == "created":
                await conn.execute(
                    "UPDATE sessions SET status = 'in_progress', started_at = COALESCE(started_at, now()) "
                    "WHERE id = $1",
                    session_id,
                )
        candidate_identity = session_id

    offer_sdp = await request.body()
    if not offer_sdp:
        raise HTTPException(status_code=400, detail="Missing SDP offer body.")

    multipart_fields = {
        "sdp": (None, offer_sdp.decode("utf-8"), "application/sdp"),
        "session": (None, json.dumps(session_config()), "application/json"),
    }

    upstream = await call_with_retry(
        lambda: HTTP_CLIENT.post(
            "https://api.openai.com/v1/realtime/calls",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "OpenAI-Safety-Identifier": safety_identifier(candidate_identity),
            },
            files=multipart_fields,
            timeout=45.0,
        )
    )

    if upstream.status_code >= 400:
        log_event(
            "realtime_session_failed",
            session_id=candidate_identity or "",
            status_code=upstream.status_code,
        )
        raise HTTPException(
            status_code=upstream.status_code,
            detail=upstream.text,
        )

    log_event("realtime_session_created", session_id=candidate_identity or "")
    return Response(content=upstream.text, media_type="application/sdp")
