-- Mirrors the record_answer_assessment tool payload (Phase 2).
CREATE TABLE IF NOT EXISTS assessments (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    topic TEXT NOT NULL DEFAULT '',
    coverage TEXT NOT NULL CHECK (coverage IN ('strong', 'partial', 'weak', 'declined')),
    follow_up_needed BOOLEAN NOT NULL DEFAULT false,
    note TEXT NOT NULL DEFAULT '',
    at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_assessments_session_at ON assessments (session_id, at);
