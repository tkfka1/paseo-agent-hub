import { useEffect, useState } from "react";
import { api } from "../../api";
import { useNow } from "../../hooks";
import { formatClock, formatDuration, turnTiming, type Agent } from "../../types";

/** Agent name in the header. Double-click or the pencil edits it; Enter saves, Esc cancels. */
export function AgentTitle({ hostId, agentId, title }: { hostId: string; agentId: string; title: string | null }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = () => {
    setValue(title ?? "");
    setError(null);
    setEditing(true);
  };
  const save = async () => {
    const name = value.trim();
    if (!name || name === title) return setEditing(false);
    setBusy(true);
    try {
      await api.renameAgent(hostId, agentId, name);
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (editing) {
    return (
      <form
        className="title-edit"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          autoFocus
          value={value}
          maxLength={200}
          disabled={busy}
          aria-label="에이전트 이름"
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
          onBlur={() => void save()}
        />
        {error ? <span className="error small">{error}</span> : null}
      </form>
    );
  }
  return (
    <h2 className="agent-title" onDoubleClick={start} title="더블클릭해서 이름 바꾸기">
      <span>{title || "(제목 없음)"}</span>
      <button type="button" className="icon rename" aria-label="이름 바꾸기" onClick={start}>
        ✎
      </button>
    </h2>
  );
}

/** Memo shown under the header. Click to edit; blur or Ctrl/⌘+Enter saves, Esc cancels. */
export function NoteBar({
  hostId,
  agentId,
  note,
  editing,
  setEditing,
}: {
  hostId: string;
  agentId: string;
  note: string;
  editing: boolean;
  setEditing: (v: boolean) => void;
}) {
  const [draft, setDraft] = useState(note);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (editing) setDraft(note);
  }, [editing, note]);
  if (!editing && !note) return null;
  const save = () => {
    setEditing(false);
    if (draft.trim() === note) return;
    api.setNote(hostId, agentId, draft).catch((e) => setError((e as Error).message));
  };
  if (!editing)
    return (
      <div className="note-bar" role="button" tabIndex={0} title="메모 수정" onClick={() => setEditing(true)} onKeyDown={(e) => e.key === "Enter" && setEditing(true)}>
        <span className="note-text">{note}</span>
        {error ? <span className="error small">{error}</span> : null}
      </div>
    );
  return (
    <div className="note-bar editing">
      <textarea
        autoFocus
        value={draft}
        maxLength={4000}
        rows={Math.min(6, Math.max(2, draft.split("\n").length))}
        placeholder="메모"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          }
        }}
      />
    </div>
  );
}

/** In the header: "14:02 시작 · 3분 12초째" while running (ticks every second), or how long the last turn took. */
export function TurnTime({ agent, fallback }: { agent: Agent; fallback: string }) {
  const now = useNow(agent.status === "running" ? 1000 : 30_000);
  const t = turnTiming(agent, now);
  if (!t) return <>{` · ${fallback}`}</>;
  if (t.running && agent.turnStartedAt)
    return (
      <span className="turn-time running" title={t.title}>
        {` · ${formatClock(agent.turnStartedAt, now)} 시작 · ${formatDuration(now - Date.parse(agent.turnStartedAt))}째`}
      </span>
    );
  return (
    <span className="turn-time" title={t.title}>
      {` · ${t.text} · ${fallback}`}
    </span>
  );
}

/** Archived agents are read-only until restored; restoring keeps the whole conversation. */
export function Unarchive({ hostId, agentId, onDone }: { hostId: string; agentId: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="composer archived-bar">
      <span className="muted">보관된 에이전트</span>
      <span className="spacer" />
      {error ? <span className="error small">{error}</span> : null}
      <button
        type="button"
        className="button primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          api
            .unarchive(hostId, agentId)
            .then(onDone)
            .catch((e) => setError((e as Error).message))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "되살리는 중…" : "다시 시작"}
      </button>
    </div>
  );
}
