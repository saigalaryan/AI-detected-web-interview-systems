-- Mirrors the frontend's TurnMetric (Phase 4): one row per candidate turn.
CREATE TABLE IF NOT EXISTS turn_metrics (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    turn_index INTEGER NOT NULL,
    candidate_speech_ended_at TIMESTAMPTZ NOT NULL,
    first_agent_audio_at TIMESTAMPTZ,
    tool_name TEXT,
    tool_ms INTEGER,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_turn_metrics_session_at ON turn_metrics (session_id, at);
