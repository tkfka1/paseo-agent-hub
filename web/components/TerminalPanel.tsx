import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { Terminal } from "../types";

/**
 * Terminal view backed by capture polling and line input. It shows the last 400 lines and sends
 * typed commands plus common control keys. Full-screen TUI programs are not supported here.
 */
export function TerminalPanel({ hostId, workspaceId }: { hostId: string; workspaceId: string }) {
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const screen = useRef<HTMLPreElement>(null);

  const refreshList = async () => {
    try {
      const list = await api.terminals(hostId, workspaceId);
      setTerminals(list);
      setActive((current) => current ?? list[0]?.id ?? null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    setActive(null);
    void refreshList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, workspaceId]);

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const tick = async () => {
      try {
        const result = await api.capture(hostId, active);
        if (!stopped) setLines(result.lines);
      } catch (e) {
        if (!stopped) setError((e as Error).message);
      }
    };
    void tick();
    const timer = setInterval(tick, 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [hostId, active]);

  useEffect(() => {
    const el = screen.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const create = async () => {
    try {
      const terminal = await api.createTerminal(hostId, workspaceId);
      await refreshList();
      setActive(terminal.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const send = async (body: { text?: string; keys?: string }) => {
    if (!active) return;
    try {
      await api.terminalInput(hostId, active, body);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="terminal-panel">
      <div className="terminal-tabs">
        {terminals.map((t, i) => (
          <button key={t.id} className={`chip ${active === t.id ? "active" : ""}`} onClick={() => setActive(t.id)}>
            {t.name || `터미널 ${i + 1}`}
          </button>
        ))}
        <button className="chip" onClick={() => void create()}>
          + 새 터미널
        </button>
        {active ? (
          <button
            className="chip danger"
            onClick={() =>
              void api.killTerminal(hostId, active).then(() => {
                setActive(null);
                setLines([]);
                void refreshList();
              })
            }
          >
            닫기
          </button>
        ) : null}
      </div>
      {error ? <div className="error small">{error}</div> : null}
      {active ? (
        <>
          <pre className="terminal-screen" ref={screen}>
            {lines.join("\n")}
          </pre>
          <form
            className="terminal-input"
            onSubmit={(e) => {
              e.preventDefault();
              void send({ text: `${input}\r` });
              setInput("");
            }}
          >
            <span>$</span>
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="명령 입력 후 Enter" spellCheck={false} autoComplete="off" />
            <button type="button" className="chip" onClick={() => void send({ keys: "C-c" })}>
              Ctrl+C
            </button>
            <button type="button" className="chip" onClick={() => void send({ keys: "Tab" })}>
              Tab
            </button>
          </form>
        </>
      ) : (
        <p className="muted small">터미널이 없습니다. 새 터미널을 여세요.</p>
      )}
    </div>
  );
}
