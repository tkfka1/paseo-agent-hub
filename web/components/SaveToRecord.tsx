import { useState } from "react";
import { recordsApi } from "../records";
import { href } from "../router";

/** A title for saved text: its first heading or line. */
export function recordTitle(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return line.replace(/^#+\s*/, "").replace(/[*_`]/g, "").slice(0, 80) || "에이전트 답변";
}

/** Saves an agent reply as a 메모 or a 위키 document, then links to it. */
export function SaveToRecord({ text, className = "" }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<{ label: string; to: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = (kind: "notes" | "wiki") => {
    setError(null);
    const done = (label: string, to: string) => (setSaved({ label, to }), setOpen(false));
    const fail = (e: Error) => setError(e.message);
    if (kind === "notes") void recordsApi.addNote({ body: text }).then((n) => done("메모", href({ page: "notes", id: n.id })), fail);
    else void recordsApi.addWiki({ title: recordTitle(text), tag: "에이전트", content: text }).then((d) => done("위키", href({ page: "wiki", slug: d.slug })), fail);
  };
  return (
    <>
      <button type="button" className={`copy-btn ${saved ? "ok" : ""} ${className}`} title="메모나 위키로 저장" aria-label="메모나 위키로 저장" aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen(!open))}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 3h12v18l-6-4-6 4z" />
        </svg>
        <span className="copy-label">저장</span>
      </button>
      {open ? (
        <span className="msg-save-menu">
          <button type="button" className="hk-btn hk-btn--sm" onClick={() => save("notes")}>
            메모로
          </button>
          <button type="button" className="hk-btn hk-btn--sm" onClick={() => save("wiki")}>
            위키 문서로
          </button>
        </span>
      ) : null}
      {saved && !open ? (
        <a className="msg-save-done small" href={saved.to}>
          {saved.label}에 저장됨 · 열기
        </a>
      ) : null}
      {error ? <span className="error small">{error}</span> : null}
    </>
  );
}
