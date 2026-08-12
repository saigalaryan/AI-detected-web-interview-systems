"use client";

import { Copy, ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import type { StoredSession } from "../sessionStore";
import { readSessions } from "../sessionStore";

export default function AdminDashboard() {
  const [sessions, setSessions] = useState<StoredSession[]>([]);

  const load = () => setSessions(readSessions());

  useEffect(() => {
    load();
    window.addEventListener("storage", load);
    return () => window.removeEventListener("storage", load);
  }, []);

  return (
    <main className="admin-shell">
      <section className="topbar">
        <div>
          <p className="eyebrow">Sender dashboard</p>
          <h1>Interview Control Center</h1>
        </div>
        <button onClick={load}>
          <RefreshCw size={18} />
          Refresh
        </button>
      </section>

      <section className="admin-grid">
        {sessions.length === 0 && (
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
                <p>{session.role} · {session.durationMinutes} min · {session.maxQuestions ?? 8} questions</p>
              </div>
              <span className={`pill pill-${session.status}`}>{session.status}</span>
            </div>

            <div className="admin-actions">
              <button onClick={() => navigator.clipboard.writeText(session.link)}>
                <Copy size={16} />
                Copy
              </button>
              <a className="button-link" href={session.link}>
                <ExternalLink size={16} />
                Open
              </a>
            </div>

            <div className="admin-meta">
              <span>Created: {new Date(session.createdAt).toLocaleString()}</span>
              {session.startedAt && <span>Started: {new Date(session.startedAt).toLocaleString()}</span>}
              {session.completedAt && <span>Completed: {new Date(session.completedAt).toLocaleString()}</span>}
            </div>

            <div className="admin-flags">
              <strong>Integrity warnings</strong>
              {session.integrityWarnings.length === 0 ? (
                <span>No flags recorded</span>
              ) : (
                session.integrityWarnings.map((flag, index) => <span key={`${flag}-${index}`}>{flag}</span>)
              )}
            </div>

            {session.latency && session.latency.turns > 0 && (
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
                  <span>Router fast-path hit rate: {Math.round(session.latency.routerHitRate * 100)}%</span>
                </div>
              </div>
            )}

            {session.report && (
              <div className="report-box">
                <strong>Interview report</strong>
                <p>{session.report.summary}</p>
                <div className="score-row">
                  <span>Communication: {session.report.communication_rating}/10</span>
                  <span>Technical depth: {session.report.technical_depth}/10</span>
                  <span>Integrity: {session.report.integrity_risk}</span>
                </div>
                <p><b>Strengths:</b> {session.report.strengths.join(", ")}</p>
                <p><b>Weaknesses:</b> {session.report.weaknesses.join(", ")}</p>
                <p><b>Recommendation:</b> {session.report.overall_recommendation}</p>
                {session.report.answer_evaluations?.length > 0 && (
                  <div className="answer-evals">
                    <strong>Answer comparison</strong>
                    {session.report.answer_evaluations.map((evaluation, index) => (
                      <div className="answer-eval" key={`${evaluation.question}-${index}`}>
                        <span>Q{index + 1}: {evaluation.question}</span>
                        <span><b>Expected:</b> {evaluation.expected_answer}</span>
                        <span><b>Candidate:</b> {evaluation.candidate_answer}</span>
                        <span>
                          Correctness {evaluation.correctness_score}/10 · Completeness {evaluation.completeness_score}/10 · Accuracy {evaluation.technical_accuracy}/10
                        </span>
                        <span>{evaluation.feedback}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </article>
        ))}
      </section>
    </main>
  );
}
