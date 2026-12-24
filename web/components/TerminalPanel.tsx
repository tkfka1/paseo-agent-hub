import { useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { api } from "../api";
import { copyText } from "./Copy";
import { refreshTerminals } from "../terminals";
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
      const list = await refreshTerminals(hostId, workspaceId);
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

export function LiveTerminal({ hostId, terminalId, onGone }: { hostId: string; terminalId: string; onGone: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const socket = useRef<WebSocket | null>(null);
  const term = useRef<XTerm | null>(null);
  // "ended": the terminal itself is gone. A dropped connection (the phone left the app, the network
  // changed) is "reconnecting": it comes back by itself, and the host redraws the screen.
  const [state, setState] = useState<"connecting" | "live" | "reconnecting" | "ended">("connecting");
  const [note, setNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flash = (text: string) => {
    setNote(text);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), 1600);
  };
  /** Everything in the terminal: the scrollback and the screen, as text. */
  const allText = () => {
    const x = term.current;
    if (!x) return "";
    const lines: string[] = [];
    const buf = x.buffer.active;
    for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? "");
    return lines.join("\n").replace(/\n+$/, "");
  };
  // A phone cannot select inside the terminal (it is drawn, not text): 복사 shows its text as a page
  // of plain text instead, where the phone's own press-and-hold selection and copy work.
  const [textView, setTextView] = useState<string | null>(null);
  const textRef = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (textView !== null && textRef.current) textRef.current.scrollTop = textRef.current.scrollHeight;
  }, [textView]);
  /** The selection, or (with nothing selected) the whole screen and scrollback. */
  const copy = async (fallbackAll: boolean) => {
    const x = term.current;
    if (!x) return;
    let text = x.getSelection();
    if (!text && fallbackAll) text = allText();
    if (!text) return;
    flash((await copyText(text)) ? (x.hasSelection() ? "선택한 글자를 복사했습니다" : "화면 전체를 복사했습니다") : "복사하지 못했습니다");
    x.focus();
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) term.current?.paste(text);
    } catch {
      flash("붙여넣기 권한이 없습니다. Ctrl+V(⌘V)를 쓰세요");
    }
    term.current?.focus();
  };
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
      // Programs that use the mouse (tmux, TUIs) still let you select with Option (Mac) or Shift held.
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: false,
    });
    // Copy like a desktop terminal: Ctrl+C copies when something is selected (otherwise it interrupts),
    // Ctrl+Shift+C always copies, ⌘C on a Mac; Ctrl+Shift+V pastes.
    xterm.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const k = e.key.toLowerCase();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && k === "c" && (e.shiftKey || e.metaKey || xterm.hasSelection())) {
        e.preventDefault();
        void copy(false).then(() => xterm.clearSelection());
        return false;
      }
      if (mod && e.shiftKey && k === "v") {
        e.preventDefault();
        void paste();
        return false;
      }
      return true;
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
    let gone = false; // the terminal ended, or this view closed: no more connecting
    let retry: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    let hiddenAt = 0;
    const connect = () => {
      clearTimeout(retry);
      if (gone) return;
      const old = socket.current;
      if (old) {
        old.onclose = null;
        old.close();
      }
      const ws = new WebSocket(
        `${base}/api/hosts/${encodeURIComponent(hostId)}/terminals/${encodeURIComponent(terminalId)}/stream?rows=${xterm.rows}&cols=${xterm.cols}`,
      );
      ws.binaryType = "arraybuffer";
      socket.current = ws;
      let fresh = true;
      ws.onopen = () => {
        tries = 0;
        setState("live");
      };
      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          try {
            const m = JSON.parse(e.data);
            // The program in it exited: the terminal is over. Anything else (the host dropped for a
            // moment) is a connection to try again.
            if (m.t === "end" && m.reason === "exited") {
              gone = true;
              setState("ended");
              onGone();
            } else if (m.t === "end") onGone();
          } catch {
            /* ignore */
          }
          return;
        }
        // The host starts every connection with the whole screen: start from a clean one.
        if (fresh) {
          fresh = false;
          xterm.reset();
        }
        xterm.write(new Uint8Array(e.data as ArrayBuffer));
      };
      ws.onclose = () => {
        if (gone || socket.current !== ws) return;
        setState("reconnecting");
        // Try again soon while the app is on screen; when it is in the background, on return.
        if (document.visibilityState === "visible") retry = setTimeout(connect, Math.min(5000, 500 * 2 ** tries++));
      };
    };
    // Back in the app: iOS freezes the page in the background and its connection may be dead without
    // saying so, so after a while away it connects again right away instead of waiting for a timeout.
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt = Date.now();
        return;
      }
      const open = socket.current?.readyState === WebSocket.OPEN;
      if (!open || Date.now() - hiddenAt > 5000) {
        tries = 0;
        connect();
      }
    };
    const onOnline = () => socket.current?.readyState !== WebSocket.OPEN && ((tries = 0), connect());
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);
    window.addEventListener("online", onOnline);
    connect();
    const input = xterm.onData((d) => send(d));
    const resized = xterm.onResize(({ rows, cols }) => {
      if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ t: "resize", rows, cols }));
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
      gone = true;
      clearTimeout(retry);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      window.removeEventListener("online", onOnline);
      if (socket.current) {
        socket.current.onclose = null;
        socket.current.close();
      }
      xterm.dispose();
      term.current = null;
      socket.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostId, terminalId]);

  return (
    <>
      <div className="terminal-wrap">
        <div
          className="terminal-screen"
          ref={box}
          onClick={() => term.current?.focus()}
          onContextMenu={(e) => {
            // Right-click copies the selection (and keeps the browser menu when nothing is selected).
            if (term.current?.hasSelection()) {
              e.preventDefault();
              void copy(false);
            }
          }}
        />
        <div className="terminal-actions">
          {note ? <span className="terminal-note" role="status">{note}</span> : null}
          <button
            type="button"
            className="chip"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => (matchMedia("(pointer: coarse)").matches && !term.current?.hasSelection() ? setTextView(allText()) : void copy(true))}
            title="선택한 글자를 복사합니다. 선택이 없으면 화면 전체를 복사합니다. Ctrl+C(선택 중) · Ctrl+Shift+C · ⌘C · 오른쪽 클릭도 됩니다. 프로그램이 마우스를 쓰면 Shift(Mac은 Option)를 누른 채 끌어서 선택하세요."
          >
            복사
          </button>
          <button type="button" className="chip" onMouseDown={(e) => e.preventDefault()} onClick={() => void paste()} title="클립보드 내용을 붙여넣습니다 (Ctrl+V · Ctrl+Shift+V · ⌘V)">
            붙여넣기
          </button>
        </div>
        {textView !== null ? (
          <div className="terminal-text" role="dialog" aria-label="터미널 글자 복사">
            <div className="terminal-text-head">
              <span className="small">길게 눌러 골라서 복사하세요</span>
              <span className="spacer" />
              <button type="button" className="chip" onClick={() => void copyText(textView).then((ok) => flash(ok ? "전체를 복사했습니다" : "복사하지 못했습니다"))}>
                전체 복사
              </button>
              <button type="button" className="chip" onClick={() => setTextView(null)}>
                닫기
              </button>
            </div>
            <pre ref={textRef}>{textView || "(빈 화면)"}</pre>
          </div>
        ) : null}
      </div>
      <div className="terminal-keys">
        {state !== "live" ? <span className="muted small">{state === "connecting" ? "연결하는 중…" : state === "reconnecting" ? "다시 연결하는 중…" : "터미널이 끝났습니다"}</span> : null}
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
