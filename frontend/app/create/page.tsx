"use client";

import { Copy, ExternalLink, LayoutDashboard, UserRound } from "lucide-react";
import { useState } from "react";
import { createSession } from "../sessionStore";

export default function CreateInterviewLink() {
  const [candidateName, setCandidateName] = useState("");
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [maxQuestions, setMaxQuestions] = useState(8);
  const [interviewLink, setInterviewLink] = useState("");
  const [creating, setCreating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  const linkReady = candidateName.trim().length > 0;

  // Phase 6: the link is minted server-side (POST /api/sessions) with a
  // signed token — there is no longer a client-generated id or a plain
  // duration/questions query string to edit. The backend is the only place
  // duration_minutes/max_questions get decided.
  const generateLink = async () => {
    if (!linkReady || creating) return;
    setError("");
    setCreating(true);
    try {
      const result = await createSession({
        candidateName: candidateName.trim(),
        role: "Discovery Intake",
        template: "Discovery Intake",
        durationMinutes,
        maxQuestions,
      });
      setInterviewLink(result.link);
    } catch (err) {
      setInterviewLink("");
      setError(err instanceof Error ? err.message : "Could not create the interview link.");
    } finally {
      setCreating(false);
    }
  };

  const copyLink = async () => {
    if (!interviewLink) return;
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
                onChange={(event) => {
                  setCandidateName(event.target.value);
                  setInterviewLink("");
                }}
                placeholder="Example: Priya Sharma"
              />
            </div>
          </label>
          <label>
            Duration
            <select
              value={durationMinutes}
              onChange={(event) => {
                setDurationMinutes(Number(event.target.value));
                setInterviewLink("");
              }}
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
              onChange={(event) => {
                setMaxQuestions(Number(event.target.value));
                setInterviewLink("");
              }}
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
          <code>
            {interviewLink || (linkReady ? "Click Generate link" : "Enter candidate name to generate a link")}
          </code>
        </div>

        {error && <div className="error">{error}</div>}

        <div className="create-actions">
          {interviewLink ? (
            <button className="primary" onClick={copyLink}>
              <Copy size={18} />
              {copied ? "Copied" : "Copy link"}
            </button>
          ) : (
            <button className="primary" onClick={generateLink} disabled={!linkReady || creating}>
              <Copy size={18} />
              {creating ? "Generating..." : "Generate link"}
            </button>
          )}
          <a className={`button-link ${interviewLink ? "" : "disabled"}`} href={interviewLink || "#"}>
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
