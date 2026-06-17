"use client";

import { Copy, ExternalLink, LayoutDashboard, UserRound } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { upsertSession } from "../sessionStore";

export default function CreateInterviewLink() {
  const [candidateName, setCandidateName] = useState("");
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [maxQuestions, setMaxQuestions] = useState(8);
  const [sessionId] = useState(() => crypto.randomUUID());
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const linkReady = candidateName.trim().length > 0;

  const interviewLink = useMemo(() => {
    if (!origin || !linkReady) return "";
    const params = new URLSearchParams();
    params.set("id", sessionId);
    params.set("name", candidateName.trim());
    params.set("duration", String(durationMinutes));
    params.set("questions", String(maxQuestions));
    return `${origin}/?${params.toString()}`;
  }, [candidateName, durationMinutes, linkReady, maxQuestions, origin, sessionId]);

  const copyLink = async () => {
    if (!linkReady) return;
    upsertSession({
      id: sessionId,
      candidateName: candidateName.trim(),
      role: "Discovery Intake",
      template: "Discovery Intake",
      durationMinutes,
      maxQuestions,
      link: interviewLink,
      status: "created",
      createdAt: new Date().toISOString(),
      integrityWarnings: [],
    });
    await navigator.clipboard.writeText(interviewLink);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <main className="create-shell">
      <section className="create-panel">
        <div className="create-heading">
          <p className="eyebrow">Sender setup</p>
          <h1>Create interview link</h1>
          <p>
            Enter the participant details. The receiver will only see the locked
            interview session, not this setup page.
          </p>
        </div>

        <div className="create-form">
          <label>
            Participant name
            <div className="input-icon">
              <UserRound size={18} />
              <input
                value={candidateName}
                onChange={(event) => setCandidateName(event.target.value)}
                placeholder="Example: Priya Sharma"
              />
            </div>
          </label>
          <label>
            Duration
            <select
              value={durationMinutes}
              onChange={(event) => setDurationMinutes(Number(event.target.value))}
            >
              <option value={15}>15 minutes</option>
              <option value={30}>30 minutes</option>
              <option value={45}>45 minutes</option>
              <option value={60}>60 minutes</option>
            </select>
          </label>
          <label>
            Question limit
            <select
              value={maxQuestions}
              onChange={(event) => setMaxQuestions(Number(event.target.value))}
            >
              <option value={5}>5 questions</option>
              <option value={8}>8 questions</option>
              <option value={10}>10 questions</option>
              <option value={15}>15 questions</option>
            </select>
          </label>
        </div>

        <div className="link-card">
          <span>Candidate link</span>
          <code>{linkReady ? interviewLink : "Enter candidate name to generate a link"}</code>
        </div>

        <div className="create-actions">
          <button className="primary" onClick={copyLink} disabled={!linkReady}>
            <Copy size={18} />
            {copied ? "Copied" : "Copy link"}
          </button>
          <a className={`button-link ${linkReady ? "" : "disabled"}`} href={linkReady ? interviewLink : "#"}>
            <ExternalLink size={18} />
            Open interview
          </a>
          <a className="button-link" href="/admin">
            <LayoutDashboard size={18} />
            Admin dashboard
          </a>
        </div>
      </section>
    </main>
  );
}
