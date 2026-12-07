import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "../api";
import type { Terminal } from "../types";

/** Keys a phone keyboard does not have. */
const KEYS: Array<[string, string]> = [
  ["Esc", "\x1b"],
  ["Tab", "\t"],
  ["Ctrl+C", "\x03"],
  ["Ctrl+D", "\x04"],
  ["↑", "\x1b[A"],
  ["↓", "\x1b[B"],
  ["←", "\x1b[D"],
  ["→", "\x1b[C"],
];

/** A real terminal (xterm.js) on the workspace's Paseo terminal: keystrokes go straight through, full-screen programs work. */
export function TerminalPanel({ hostId, workspaceId }: { hostId: string; workspaceId: string }) {
  const [terminals, setTerminals] = useState<Terminal[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshList = async () => {
    try {
      const list = await api.terminals(hostId, workspaceId);
      setTerminals(list);
      setActive((current) => (current && list.some((t) => t.id === current) ? current : (list[0]?.id ?? null)));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  useEffect(() => {
    setActive(null);
    void refreshList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, workspaceId]);

  const create = async () => {
    try {
      const terminal = await api.createTerminal(hostId, workspaceId);
      await refreshList();
      setActive(terminal.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="terminal-panel">
      <div className="terminal-tabs">
        {terminals.map((t, i) => (
          <button key={t.id} type="button" className={`chip ${active === t.id ? "active" : ""}`} onClick={() => setActive(t.id)}>
            {t.name || `터미널 ${i + 1}`}
          </button>
        ))}
        <button type="button" className="chip" onClick={() => void create()}>
          + 새 터미널
        </button>
        {active ? (
          <button
            type="button"
            className="chip danger"
            onClick={() =>
              void api.killTerminal(hostId, active).then(() => {
                setActive(null);
                void refreshList();
              })
            }
          >
            닫기
          </button>
        ) : null}
      </div>
      {error ? <div className="error small">{error}</div> : null}
      {active ? <LiveTerminal key={active} hostId={hostId} terminalId={active} onGone={() => void refreshList()} /> : <p className="muted small terminal-empty">터미널 없음</p>}
    </div>
  );
}

function LiveTerminal({ hostId, terminalId, onGone }: { hostId: string; terminalId: string; onGone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const term = useRef<XTerm | null>(null);
  const [state, setState] = useState<"connecting" | "live" | "ended">("connecting");
  const send = (d: string) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ t: "in", d }));
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const css = getComputedStyle(document.documentElement);
    const xterm = new XTerm({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      scrollback: 5000,
      allowProposedApi: false,
      theme: { background: "#0b0d10", foreground: "#d1d5db", cursor: css.getPropertyValue("--accent").trim() || "#3b82f6", selectionBackground: "#334155" },
    });
    const fit = new FitAddon();
    xterm.loadAddon(fit);
    xterm.open(el);
    term.current = xterm;
    try {
      fit.fit();
    } catch {
      /* not laid out yet */
    }
    const base = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
    const ws = new WebSocket(
      `${base}/api/hosts/${encodeURIComponent(hostId)}/terminals/${encodeURIComponent(terminalId)}/stream?rows=${xterm.rows}&cols=${xterm.cols}`,
    );
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    ws.onopen = () => setState("live");
    ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        try {
          const m = JSON.parse(e.data);
          if (m.t === "end") {
            setState("ended");
            onGone();
          }
        } catch {
          /* ignore */
        }
        return;
      }
      xterm.write(new Uint8Array(e.data as ArrayBuffer));
    };
    ws.onclose = () => setState((s) => (s === "ended" ? s : "ended"));
    const input = xterm.onData((d) => send(d));
    const resized = xterm.onResize(({ rows, cols }) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "resize", rows, cols }));
    });
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* hidden */
      }
    });
    observer.observe(el);
    xterm.focus();
    return () => {
      observer.disconnect();
      input.dispose();
      resized.dispose();
      ws.close();
      xterm.dispose();
      term.current = null;
      socket.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, terminalId]);

  return (
    <>
      <div className="terminal-screen" ref={box} onClick={() => term.current?.focus()} />
      <div className="terminal-keys">
        {state !== "live" ? <span className="muted small">{state === "connecting" ? "연결하는 중…" : "연결이 끊겼습니다"}</span> : null}
        {KEYS.map(([label, seq]) => (
          <button
            key={label}
            type="button"
            className="chip"
            // Keep focus in the terminal so the soft keyboard stays up.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => (send(seq), term.current?.focus())}
          >
            {label}
          </button>
        ))}
      </div>
    </>
  );
}
