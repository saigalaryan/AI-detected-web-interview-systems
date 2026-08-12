"use client";

import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { SessionDetail } from "../sessionStore";
import { getSessionDetail, listSessions } from "../sessionStore";

export default function AdminDashboard() {
  const [sessions, setSessions] = useState<SessionDetail[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const summaries = await listSessions();
      const details = await Promise.all(
        summaries.map((summary) => getSessionDetail(summary.id).catch(() => null))
      );
      setSessions(details.filter((detail): detail is SessionDetail => detail !== null));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load interview sessions.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  return (
    <main className="admin-shell">
      <section className="topbar">
        <div>
          <p className="eyebrow">Sender dashboard</p>
          <h1>Interview Control Center</h1>
        </div>
        <button onClick={load} disabled={loading}>
          <RefreshCw size={18} />
          {loading ? "Loading..." : "Refresh"}
        </button>
      </section>

      {error && <div className="error">{error}</div>}

      <section className="admin-grid">
        {!loading && sessions.length === 0 && !error && (
          <div className="empty-state">
            <h2>No interviews created yet</h2>
            <p>Create a link from the sender setup page first.</p>
            <a className="button-link" href="/create">Create interview</a>
          </div>
        )}

        {sessions.map((session) => (
          <article className="admin-card" key={session.id}>
            <div className="admin-card-head">
              <div>
                <h2>{session.candidateName}</h2>
                <p>{session.role} · {session.durationMinutes} min · {session.maxQuestions} questions</p>
              </div>
              <span className={`pill pill-${session.status}`}>{session.status}</span>
            </div>

            <div className="admin-actions">
              <button onClick={() => navigator.clipboard.writeText(session.id)}>
                <Copy size={16} />
                Copy session ID
              </button>
              {/* Phase 6: the candidate link itself embeds a signed, time-
                  limited token that is only returned once at creation time
                  (POST /api/sessions) and is never stored server-side —
                  there is nothing to re-open here after the fact. */}
              <a className="button-link disabled" href="#" title="Links are shown once at creation and are not stored">
                <ExternalLink size={16} />
                Link not retrievable
              </a>
            </div>

            <div className="admin-meta">
              <span>Created: {new Date(session.createdAt).toLocaleString()}</span>
              {session.startedAt && <span>Started: {new Date(session.startedAt).toLocaleString()}</span>}
              {session.completedAt && <span>Completed: {new Date(session.completedAt).toLocaleString()}</span>}
            </div>

            <div className="admin-flags">
              <strong>Integrity events</strong>
              {session.integrityEvents.length === 0 ? (
                <span>No flags recorded</span>
              ) : (
                session.integrityEvents.map((flag, index) => <span key={`${flag}-${index}`}>{flag}</span>)
              )}
            </div>

            {typeof session.latency.turns === "number" && session.latency.turns > 0 && (
              <div className="report-box">
                <strong>Realtime latency (candidate speech end → first agent audio)</strong>
                <div className="score-row">
                  <span>p50: {session.latency.p50} ms</span>
                  <span>p95: {session.latency.p95} ms</span>
                  <span>Worst: {session.latency.worst} ms</span>
                </div>
                <div className="score-row">
                  <span>Turns: {session.latency.turns}</span>
                  <span>Tool calls: {session.latency.toolTurns} (avg {session.latency.avgToolMs} ms)</span>
                  <span>Router fast-path hit rate: {Math.round((session.latency.routerHitRate ?? 0) * 100)}%</span>
                </div>
              </div>
            )}

            {session.assessments.length > 0 && (
              <div className="report-box">
                <strong>Live assessments</strong>
                <div className="answer-evals">
                  {session.assessments.map((assessment, index) => (
                    <div className="answer-eval" key={`${assessment.topic}-${index}`}>
                      <span>
                        <b>{assessment.topic || "Untitled topic"}</b> — {assessment.coverage}
                        {assessment.follow_up_needed ? " (follow-up needed)" : ""}
                      </span>
                      {assessment.note && <span>{assessment.note}</span>}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </article>
        ))}
      </section>
    </main>
  );
}
