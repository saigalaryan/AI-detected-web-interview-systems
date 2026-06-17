# AI Interview Web Prototype

FastAPI + Next.js prototype for an AI-driven candidate interview page.

The app asks the candidate for camera, microphone, and screen-share permission, starts an AI voice interview through OpenAI Realtime, and shows local monitoring signals for movement, speaking level, and attention indicators.

## Structure

- `backend/` - FastAPI service. Keeps `OPENAI_API_KEY` on the server and creates Realtime sessions.
- `frontend/` - Next.js React app. Handles candidate UI, browser permissions, WebRTC, and local monitoring.

## Quick Start

```powershell
.\start-dev.ps1
```

Then open `http://127.0.0.1:3000`.

## Run Backend Manually

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
copy .env.example .env
```

Add your key to `backend/.env`:

```text
OPENAI_API_KEY=your_openai_api_key_here
```

Start:

```powershell
uvicorn app.main:app --reload --port 8000
```

## Run Frontend

```powershell
cd frontend
npm install
npm run dev
```

Open `http://localhost:3000`.

## Notes

- The OpenAI key is never sent to the browser.
- Monitoring is local browser-side signal extraction for prototype purposes. For production, get explicit consent, define retention rules, and use a validated proctoring/vision pipeline.
- Screen/camera/mic access only works on secure origins. `localhost` is allowed during development.
