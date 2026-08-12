// Phase 6: API client for interview sessions, replacing the old
// localStorage-backed store. The server (backend/app/main.py) is now the
// source of truth for session existence, status, duration_minutes, and
// max_questions — a candidate editing the URL can no longer change any of
// those, because none of them live in the URL anymore. See
// backend/app/auth.py for why a signed token replaced the old
// `?id=&name=&duration=&questions=` link.

export type StoredReport = {
  summary: string;
  strengths: string[];
  weaknesses: string[];
  communication_rating: number;
  technical_depth: number;
  integrity_risk: string;
  cheating_flags: string[];
  answer_evaluations: {
    question: string;
    candidate_answer: string;
    expected_answer: string;
    correctness_score: number;
    completeness_score: number;
    technical_accuracy: number;
    feedback: string;
  }[];
  overall_recommendation: string;
};

export type StoredLatencyReport = {
  turns: number;
  p50: number;
  p95: number;
  worst: number;
  toolTurns: number;
  avgToolMs: number;
  routerHitRate: number;
};

export type SessionStatus = "created" | "in_progress" | "completed" | "locked" | "expired";

export type SessionConfig = {
  id: string;
  candidateName: string;
  role: string;
  template: string;
  durationMinutes: number;
  maxQuestions: number;
  status: SessionStatus;
};

export type SessionSummary = {
  id: string;
  candidateName: string;
  role: string;
  template: string;
  durationMinutes: number;
  maxQuestions: number;
  status: SessionStatus;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
};

export type SessionDetail = SessionSummary & {
  integrityEvents: string[];
  assessments: {
    topic: string;
    coverage: string;
    follow_up_needed: boolean;
    note: string;
  }[];
  latency: Partial<StoredLatencyReport>;
};

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL ?? "http://localhost:8000";

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BACKEND_URL}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!response.ok) {
    let detail = `Request failed (${response.status}).`;
    try {
      const body = (await response.json()) as { detail?: string };
      if (body?.detail) detail = body.detail;
    } catch {
      // Response body wasn't JSON; fall back to the generic message above.
    }
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

const toCamelSession = (row: {
  id: string;
  candidate_name: string;
  role: string;
  template: string;
  duration_minutes: number;
  max_questions: number;
  status: SessionStatus;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}): SessionSummary => ({
  id: row.id,
  candidateName: row.candidate_name,
  role: row.role,
  template: row.template,
  durationMinutes: row.duration_minutes,
  maxQuestions: row.max_questions,
  status: row.status,
  createdAt: row.created_at,
  startedAt: row.started_at,
  completedAt: row.completed_at,
});

export async function createSession(input: {
  candidateName: string;
  role?: string;
  template?: string;
  durationMinutes: number;
  maxQuestions: number;
}): Promise<{ id: string; token: string; link: string; expiresAt: string }> {
  const result = await requestJson<{ id: string; token: string; link: string; expires_at: string }>(
    "/api/sessions",
    {
      method: "POST",
      body: JSON.stringify({
        candidate_name: input.candidateName,
        role: input.role ?? "Discovery Intake",
        template: input.template ?? "Discovery Intake",
        duration_minutes: input.durationMinutes,
        max_questions: input.maxQuestions,
      }),
    }
  );
  return { id: result.id, token: result.token, link: result.link, expiresAt: result.expires_at };
}

// Throws on an invalid/expired token (401), an unknown session (404), or a
// session that is already completed/locked/expired (409) — the thrown
// Error's message is the backend's specific detail string in every case,
// suitable to show the candidate directly.
export async function resolveSession(token: string): Promise<SessionConfig> {
  const result = await requestJson<{
    id: string;
    candidate_name: string;
    role: string;
    template: string;
    duration_minutes: number;
    max_questions: number;
    status: SessionStatus;
  }>("/api/sessions/resolve", {
    method: "POST",
    body: JSON.stringify({ token }),
  });
  return {
    id: result.id,
    candidateName: result.candidate_name,
    role: result.role,
    template: result.template,
    durationMinutes: result.duration_minutes,
    maxQuestions: result.max_questions,
    status: result.status,
  };
}

export async function updateSessionStatus(
  sessionId: string,
  token: string,
  status: "in_progress" | "completed" | "locked"
): Promise<void> {
  await requestJson(`/api/sessions/${sessionId}/status`, {
    method: "POST",
    body: JSON.stringify({ token, status }),
  });
}

export async function listSessions(): Promise<SessionSummary[]> {
  const rows = await requestJson<
    {
      id: string;
      candidate_name: string;
      role: string;
      template: string;
      duration_minutes: number;
      max_questions: number;
      status: SessionStatus;
      created_at: string;
      started_at: string | null;
      completed_at: string | null;
    }[]
  >("/api/sessions");
  return rows.map(toCamelSession);
}

export async function getSessionDetail(sessionId: string): Promise<SessionDetail> {
  const row = await requestJson<{
    id: string;
    candidate_name: string;
    role: string;
    template: string;
    duration_minutes: number;
    max_questions: number;
    status: SessionStatus;
    created_at: string;
    started_at: string | null;
    completed_at: string | null;
    integrity_events: string[];
    assessments: { topic: string; coverage: string; follow_up_needed: boolean; note: string }[];
    latency: Partial<{
      turns: number;
      p50: number;
      p95: number;
      worst: number;
      tool_turns: number;
      avg_tool_ms: number;
      router_hit_rate: number;
    }>;
  }>(`/api/sessions/${sessionId}`);
  return {
    ...toCamelSession(row),
    integrityEvents: row.integrity_events,
    assessments: row.assessments,
    latency: {
      turns: row.latency.turns,
      p50: row.latency.p50,
      p95: row.latency.p95,
      worst: row.latency.worst,
      toolTurns: row.latency.tool_turns,
      avgToolMs: row.latency.avg_tool_ms,
      routerHitRate: row.latency.router_hit_rate,
    },
  };
}
