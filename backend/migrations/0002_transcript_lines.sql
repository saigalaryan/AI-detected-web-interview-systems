CREATE TABLE IF NOT EXISTS transcript_lines (
    id BIGSERIAL PRIMARY KEY,
    session_id UUID NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    speaker TEXT NOT NULL CHECK (speaker IN ('AI', 'Candidate', 'System')),
    text TEXT NOT NULL,
    at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_transcript_lines_session_at ON transcript_lines (session_id, at);
