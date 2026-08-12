-- Phase 6: interview sessions. The server is the source of truth for
-- duration_minutes and max_questions from here on — the frontend used to
-- read these from editable URL query params, which is exactly the gap this
-- table (plus the signed token in app/auth.py) closes.
CREATE TABLE IF NOT EXISTS sessions (
    id UUID PRIMARY KEY,
    candidate_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    template TEXT NOT NULL DEFAULT '',
    duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
    max_questions INTEGER NOT NULL CHECK (max_questions > 0),
    status TEXT NOT NULL DEFAULT 'created'
        CHECK (status IN ('created', 'in_progress', 'completed', 'locked', 'expired')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status);
