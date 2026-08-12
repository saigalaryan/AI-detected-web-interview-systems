# AI Interview Web Prototype

FastAPI + Next.js prototype of a browser-based AI voice interviewer. The
live interview runs over a real **OpenAI Realtime session via WebRTC**: the
browser opens a peer connection directly to OpenAI for audio, and the SDP
handshake is proxied through the FastAPI backend so the OpenAI API key
never reaches the browser (`POST /api/realtime/session` in
`backend/app/main.py` — the backend attaches the key server-side and
forwards the offer/answer, it never returns the key itself).

## Structure

- `backend/` — FastAPI service: the Realtime SDP proxy, function-calling
  tool definitions and session instructions, report generation, vision
  description, and (Phase 6) Postgres-backed session/link management.
- `frontend/` — Next.js app: the candidate interview room (WebRTC
  connection, tool execution, monitoring signals), the sender's link-
  creation page, and the admin dashboard.
- `eval/` — an offline scenario harness for the model's tool-calling
  decisions. See `eval/README.md`.

## Quick start

```powershell
.\start-dev.ps1
```

Then open `http://127.0.0.1:3000`.

### Backend manually

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
copy .env.example .env
```

Add to `backend/.env`:

```text
OPENAI_API_KEY=your_openai_api_key_here
```

Optional, for the features that depend on them (the app runs without
these — see "Known limitations"):

```text
DATABASE_URL=postgresql://user:pass@host/dbname   # Postgres session storage + persistence
JWT_SECRET=some-long-random-string                # signs interview links
INTERVIEW_LINK_TTL_HOURS=72                        # how long a created link stays valid
```

Start:

```powershell
uvicorn app.main:app --reload --port 8000
```

### Frontend manually

```powershell
cd frontend
npm install
npm run dev
```

## The live interview path

`startRealtimeInterview()` in `frontend/app/page.tsx` opens a real
`RTCPeerConnection`: it adds the candidate's (DSP-processed, see below)
microphone track, creates a data channel named `oai-events`, sends the SDP
offer to the backend's proxy, and applies the returned answer. Agent audio
arrives over the WebRTC media track and plays through an `<audio>`
element; the data channel carries the Realtime API's JSON events
(transcription, tool calls, turn-taking signals) alongside it.

### Function calling and the hybrid router

The session declares three tools (`backend/app/main.py`,
`INTERVIEW_TOOLS`):

- **`describe_visual_source(source: "camera" | "screen")`** — only called
  when the candidate directly asks what the agent can see. The model can
  ask for a screen feed it was never given consent for; refusing that is a
  guardrail in code (`executeTool()` in `frontend/app/page.tsx`), not
  something left to the prompt, so it holds even if the model ignores its
  instructions.
- **`record_answer_assessment(topic, coverage, follow_up_needed, note)`**
  — called immediately after each answer, before the next question. This
  is the primary evidence the final report is built from.
- **`end_interview(reason)`** — called when topics are covered, the
  candidate asks to stop, or after three consecutive declined answers.

In front of the model sits a small deterministic router
(`getSideQuestionAction()`) that pattern-matches a handful of common side
questions — "can you hear me," "please repeat that," "how much time is
left" — and answers them directly by injecting the canned text as an
assistant conversation item plus an out-of-band `response.create`
(`conversation: "none"`) that speaks it verbatim, skipping a full
contextual model round trip. **The router was kept, not replaced, because
these are exactly the questions where a full generation round trip adds
noticeable latency for an answer that never varies** — "yes, I can hear
you" doesn't need the model to think about what to say. Anything the
router doesn't recognize, including vision questions (the model has its
own tool for those now), falls through to the model.

### Barge-in

If the candidate starts talking while the agent is still speaking, the
client waits for a short duration-and-energy gate (300ms of continued
speech above a real energy level) before treating it as an interruption —
a cough or a brief "mm-hmm" should not cut the agent off. Once gated, it
does two things, both required: sends `conversation.item.truncate` telling
the server how much of that response the candidate actually heard (so the
model's own context doesn't end up believing it finished a sentence the
candidate never heard the second half of), and flushes local audio
playback so the interruption is heard immediately. Truncate alone doesn't
stop what's playing right now; flush alone leaves the model's memory of
the conversation wrong. Both are in `performBargeIn()`.

## Monitoring signals — described accurately

The browser samples the camera feed locally and produces three numbers,
none of which involve any trained model or face detection:

- **Movement**: frame-to-frame pixel brightness difference, averaged.
- **Brightness**: average pixel luminance across the frame.
- **A centre-of-frame light-energy heuristic**, labeled `faceSignal` in
  the code. **This is not face detection.** It measures average brightness
  inside a fixed rectangle in the middle of the frame. It cannot count
  faces, tell whether anyone is present, or detect gaze — it only tells
  you whether *something* bright enough to plausibly be a face-lit area is
  sitting in the middle of the frame. A production system needs a
  validated face/presence detection pipeline, explicit consent, and
  defined retention rules if it's going to make claims about who is
  actually in front of the camera.

## Endpointing: three signals, not one

Deciding when the candidate has finished an answer and it's time to ask
the model to respond uses three independent signals together
(`scheduleRealtimeResponseAfterCandidateSettles()`), not a single silence
timer:

- **Turn age ≥ 1300ms** — the candidate has been in this turn long enough
  that a response is plausible at all (guards against reacting to a
  one-word blip at the very start of a turn).
- **Mic quiet: level ≤ threshold for ≥ 900ms** — the microphone itself has
  gone quiet, independent of what the transcript says.
- **Transcript idle ≥ 500ms** — no new transcription fragment has arrived
  recently, independent of the mic level.
- Checked every **150ms**.

A single signal is each individually unreliable: mic level alone fires on
any pause for breath; transcript idle alone lags behind actual silence by
however long transcription takes; turn age alone doesn't know if someone
is still talking. Requiring all three together is cheap and meaningfully
cuts both premature interruptions and dead air.

## Vision tool caching

`describeVisualSource()` caches the last description per source (camera/
screen) for **15 seconds**, so a direct question doesn't always pay a full
vision-model round trip. A background monitor pre-warms this cache while
idle, alternating source every **4.8s** (camera) / **6.5s** (screen).
Frames are downscaled to **960px wide, JPEG quality 0.62** before being
sent (`captureVideoFrame()`) — enough detail for a one-sentence
description, not enough to be an expensive upload.

## Integrity signals

Browser-side heuristics, not verified against any ground truth: repeated
tab/window switches and fullscreen exits each **lock the interview after
3 occurrences**; 45 seconds of continuous audio silence and a center-frame
signal below threshold both log a flag; repeated large movement spikes log
a flag every 25th occurrence rather than every one, to avoid flooding the
log. All of this is `fallback_report()`-adjacent bookkeeping, not proof of
anything — see "Known limitations."

## Persistence and signed links (Phase 6)

Sessions are Postgres-backed (`backend/migrations/`, five tables:
`sessions`, `transcript_lines`, `integrity_events`, `assessments`,
`turn_metrics`, all but `sessions` itself with a cascading FK on
`session_id`). A candidate link carries a signed JWT
(`backend/app/auth.py`), not editable query params — `duration_minutes`
and `max_questions` always come from the server's own session row, never
from anything the client sent. `POST /api/sessions` creates a session and
mints its token; `POST /api/sessions/resolve` verifies a token and
rejects an already-completed/locked/expired session (409) or an invalid/
expired token (401) with a specific message for each. The Realtime SDP
proxy itself is gated on the same token when Postgres is configured.

Without `DATABASE_URL` set, all of the above 503s cleanly and the rest of
the app — including the Realtime proxy in an anonymous, ungated mode —
still works, so local development doesn't require a Postgres instance.

## Resilience (Phase 8)

A single shared `httpx.AsyncClient` (connection-pooled, not recreated per
request) makes every outbound OpenAI call. Failed calls retry on 429 and
5xx only, with exponential backoff **plus jitter** — without the jitter,
every client hitting the same rate limit retries on the same schedule and
the retries themselves recreate the spike. `/api/vision/describe` is
rate-limited per session (in-memory, 30 requests/60s). Every log line is a
single JSON object with `session_id` always present, so a real deployment
can filter logs by session.

## Legacy code

`frontend/app/page.tsx` has a large `// LEGACY:` block at the bottom of
the file. **This is the pre-Realtime implementation, retained
deliberately as a fast restore point — it is not the live code, and if
you're reading this file for the first time, don't assume the commented
block is what's actually running.** It's the original browser
`SpeechRecognition`-for-STT / `speechSynthesis`-for-TTS path, a hardcoded
question array, and a scripted demo mode, all superseded once real
Realtime audio replaced them. It also documents, in its own comments,
*why* a couple of pieces existed — e.g. the AI-echo word-overlap heuristic
that compensated for browser speech recognition picking up the AI's own
voice from the speakers, a problem WebRTC's own echo cancellation makes
moot. A few `useRef` declarations near the top of the component are
commented out in place rather than physically moved down to that block,
because React hooks can't be declared outside the component body.

## Evaluation harness (Phase 7)

`eval/` scores the model's tool-calling decisions against six scenarios,
via Chat Completions with the same tool definitions and instructions the
live session uses (Realtime itself can't be scripted with plain text
turns). See `eval/README.md` for the full design and, importantly, why
precision is weighted over recall: a missed tool call is a slightly worse
answer, a spurious one interrupts the candidate mid-answer.

## Known limitations

- **The centre-of-frame signal is brightness, not face detection** (see
  above) — worth repeating, since it's the easiest thing in this repo to
  overclaim.
- **No admin authentication.** `GET /api/sessions` and
  `GET /api/sessions/{id}` are open to anyone who can reach the backend.
- **The LLM-generated narrative report (summary/strengths/weaknesses/
  recommendation) is not persisted.** It's generated fresh per session and
  returned to the browser once; Postgres only durably stores the
  structured data (transcript, integrity events, assessments, turn
  metrics) — the five tables the Phase 6 migrations named. The admin
  dashboard can show a past session's assessments and latency, but not its
  narrative report, after the browser session that generated it is gone.
- **A candidate's interview link is not retrievable after creation.** The
  token is minted once by `POST /api/sessions` and never stored
  server-side; losing it means creating a new link.
- **Integrity events are only pushed in bulk, at the end of the
  interview**, not live as they happen — there is no per-event streaming
  endpoint, only the bulk persist in `persist_report_data()`.
- **Rate limiting and the Phase 4 latency aggregate store are in-memory**,
  per-process. Fine for this single-process prototype; a multi-worker
  deployment needs these in Postgres or Redis instead.
- **The Postgres layer (migrations, session endpoints, the realtime-session
  token gate) has been written carefully and unit-verified where possible,
  but has not been run against a live Postgres instance in this repo's
  development environment.** Run the migrations and exercise
  `/api/sessions*` against a real database before relying on this in place
  of a simpler setup.
- **The eval harness's model scenarios need `OPENAI_API_KEY`** to actually
  call the model; without one they report `SKIPPED`, not a false pass.
- Screen/camera/mic access only works on secure origins. `localhost` is
  allowed during development.
- Monitoring generally is local, unverified, browser-side heuristics for
  prototype purposes. Production use needs explicit consent, defined
  retention rules, and — if any presence/attention claim is going to be
  made — a validated vision pipeline, not a brightness heuristic.
