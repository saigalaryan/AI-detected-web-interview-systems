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

export type StoredSession = {
  id: string;
  candidateName: string;
  role: string;
  template: string;
  durationMinutes: number;
  maxQuestions: number;
  link: string;
  status: "created" | "in_progress" | "completed" | "locked";
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  integrityWarnings: string[];
  report?: StoredReport;
};

const KEY = "interview_sessions_v1";

export function readSessions(): StoredSession[] {
  if (typeof window === "undefined") return [];
  try {
    return JSON.parse(window.localStorage.getItem(KEY) || "[]") as StoredSession[];
  } catch {
    return [];
  }
}

export function writeSessions(sessions: StoredSession[]) {
  window.localStorage.setItem(KEY, JSON.stringify(sessions));
}

export function upsertSession(session: StoredSession) {
  const sessions = readSessions();
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index >= 0) sessions[index] = { ...sessions[index], ...session };
  else sessions.unshift(session);
  writeSessions(sessions);
}

export function updateSession(id: string, patch: Partial<StoredSession>) {
  const sessions = readSessions();
  const next = sessions.map((session) =>
    session.id === id ? { ...session, ...patch } : session
  );
  writeSessions(next);
}
