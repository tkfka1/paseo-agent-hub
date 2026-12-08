import { useState } from "react";

/** Clipboard write with a fallback for plain-HTTP or older browsers. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function CopyButton({ text, label = "복사", className = "" }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = useState<"ok" | "fail" | null>(null);
  return (
    <button
      type="button"
      className={`copy-btn ${done ?? ""} ${className}`}
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        void copyText(text).then((ok) => {
          setDone(ok ? "ok" : "fail");
          setTimeout(() => setDone(null), 1400);
        });
      }}
    >
      {done === "ok" ? (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m5 12 5 5 9-11" />
        </svg>
      ) : (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="8" y="8" width="12" height="12" rx="2.5" />
          <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
        </svg>
      )}
      <span className="copy-label" aria-live="polite">{done === "ok" ? "복사됨" : done === "fail" ? "실패" : label}</span>
    </button>
  );
}

/** Inline `code`: click copies it (unless the user is selecting text). */
export function InlineCode({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <code
      className={`copyable ${done ? "copied" : ""}`}
      title="클릭해서 복사"
      onClick={(e) => {
        if (window.getSelection()?.toString()) return;
        e.stopPropagation();
        void copyText(text).then((ok) => {
          if (!ok) return;
          setDone(true);
          setTimeout(() => setDone(false), 1000);
        });
      }}
    >
      {text}
    </code>
  );
}
