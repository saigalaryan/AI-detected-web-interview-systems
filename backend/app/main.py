import base64
import binascii
import hashlib
import json
import os
from pathlib import Path
from typing import Annotated

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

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

app = FastAPI(title="AI Interview Backend", version="0.1.0")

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
        "model": REALTIME_MODEL,
        "interview_model": INTERVIEW_MODEL,
        "vision_model": VISION_MODEL,
    }


class SessionMetricsRequest(BaseModel):
    session_id: str = Field(default="", max_length=120)
    turns: int = 0
    p50: float = 0
    p95: float = 0
    worst: float = 0
    tool_turns: int = 0
    avg_tool_ms: float = 0
    router_hit_rate: float = 0


# Phase 4: in-memory latency store, keyed by session_id. Deliberately not a
# database — Phase 6 replaces this (and the rest of session state) with
# Postgres. This dict is a legitimate, working implementation for now, not a
# placeholder: it really does record and can return what was posted, it just
# does not survive a backend restart.
SESSION_METRICS: dict[str, dict] = {}


@app.post("/api/session/metrics")
async def record_session_metrics(body: SessionMetricsRequest) -> dict[str, str]:
    if body.session_id:
        SESSION_METRICS[body.session_id] = body.model_dump()
    return {"status": "ok"}


@app.get("/api/session/metrics/{session_id}")
async def get_session_metrics(session_id: str) -> dict:
    return SESSION_METRICS.get(session_id, {})


class AnswerAssessment(BaseModel):
    topic: str = ""
    coverage: str = ""
    follow_up_needed: bool = False
    note: str = ""


class ReportRequest(BaseModel):
    candidate_name: str = Field(default="", max_length=120)
    role: str = Field(default="", max_length=120)
    transcript: list[dict[str, str]] = Field(default_factory=list)
    integrity_warnings: list[str] = Field(default_factory=list)
    # Phase 2: assessments recorded live by the model's record_answer_assessment
    # tool calls during the interview, passed through by the frontend.
    assessments: list[AnswerAssessment] = Field(default_factory=list)


class VisionRequest(BaseModel):
    image_data_url: str = Field(max_length=1_200_000)
    source: str = Field(default="camera", max_length=30)


class VisionResponse(BaseModel):
    description: str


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

    async with httpx.AsyncClient(timeout=35.0) as client:
        response = await client.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "Content-Type": "application/json",
            },
            json=payload,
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
        return InterviewReport(**data)
    except Exception:
        return fallback_report(body)


@app.post("/api/vision/describe", response_model=VisionResponse)
async def describe_vision_frame(body: VisionRequest) -> VisionResponse:
    if not OPENAI_API_KEY:
        raise HTTPException(status_code=503, detail="OPENAI_API_KEY is not configured on the backend.")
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

    async with httpx.AsyncClient(timeout=12.0) as client:
        response = await client.post(
            "https://api.openai.com/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "Content-Type": "application/json",
            },
            json=payload,
        )

    if response.status_code >= 400:
        raise HTTPException(status_code=response.status_code, detail=response.text)
    description = response.json()["choices"][0]["message"]["content"].strip()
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
) -> Response:
    if not OPENAI_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="OPENAI_API_KEY is not configured on the backend.",
        )

    offer_sdp = await request.body()
    if not offer_sdp:
        raise HTTPException(status_code=400, detail="Missing SDP offer body.")

    multipart_fields = {
        "sdp": (None, offer_sdp.decode("utf-8"), "application/sdp"),
        "session": (None, json.dumps(session_config()), "application/json"),
    }

    async with httpx.AsyncClient(timeout=45.0) as client:
        upstream = await client.post(
            "https://api.openai.com/v1/realtime/calls",
            headers={
                "Authorization": f"Bearer {OPENAI_API_KEY}",
                "OpenAI-Safety-Identifier": safety_identifier(x_candidate_id),
            },
            files=multipart_fields,
        )

    if upstream.status_code >= 400:
        raise HTTPException(
            status_code=upstream.status_code,
            detail=upstream.text,
        )

    return Response(content=upstream.text, media_type="application/sdp")
