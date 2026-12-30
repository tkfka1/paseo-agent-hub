import { useEffect, useRef, useState } from "react";
import { api, type BrowserInput, type BrowserTab } from "../api";
import { href } from "../router";

const KEYS = ["Enter", "Tab", "Backspace", "Escape"] as const;

/** One tab of the hub browser, live: its picture every second, and clicking, typing, scrolling and going to an address by hand. */
export function TabViewer({ tab, onClosed, showAgent = true }: { tab: BrowserTab; onClosed: () => void; showAgent?: boolean }) {
  const [frame, setFrame] = useState(0);
  const [url, setUrl] = useState(tab.url);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const editingUrl = useRef(false);
  const next = useRef<number | null>(null);

  useEffect(() => {
    if (!editingUrl.current) setUrl(tab.url);
  }, [tab.url]);
  useEffect(() => () => void (next.current && clearTimeout(next.current)), []);
  // The next picture is asked for when this one has arrived, so a slow link never piles requests up.
  const scheduleNext = (ms = 1200) => {
    if (next.current) clearTimeout(next.current);
    next.current = window.setTimeout(() => {
      if (document.hidden) return scheduleNext(3000);
      setFrame((f) => f + 1);
    }, ms);
  };

  const send = async (action: BrowserInput) => {
    setBusy(true);
    setError(null);
    try {
      await api.browserInput(tab.browserId, action);
      scheduleNext(150);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const clickAt = (e: React.MouseEvent<HTMLImageElement>) => {
    const el = img.current;
    if (!el || !el.naturalWidth) return;
    const r = el.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * el.naturalWidth);
    const y = Math.round(((e.clientY - r.top) / r.height) * el.naturalHeight);
    void send({ kind: "click", x, y });
  };

  return (
    <div className="browser-view" data-tab={tab.browserId}>
      <div className="browser-bar">
        <button type="button" className="button small" title="뒤로" aria-label="뒤로" disabled={busy} onClick={() => void send({ kind: "back" })}>
          ←
        </button>
        <button type="button" className="button small" title="앞으로" aria-label="앞으로" disabled={busy} onClick={() => void send({ kind: "forward" })}>
          →
        </button>
        <button type="button" className="button small" title="새로 고침" aria-label="새로 고침" disabled={busy} onClick={() => void send({ kind: "reload" })}>
          ⟳
        </button>
        <form
          className="browser-url"
          onSubmit={(e) => {
            e.preventDefault();
            editingUrl.current = false;
            if (url.trim()) void send({ kind: "navigate", url: url.trim() });
          }}
        >
          <input value={url} aria-label="주소" inputMode="url" onFocus={() => (editingUrl.current = true)} onBlur={() => (editingUrl.current = false)} onChange={(e) => setUrl(e.target.value)} />
        </form>
        <button
          type="button"
          className="button small"
          onClick={() =>
            void api
              .browserCloseTab(tab.browserId)
              .then(onClosed)
              .catch((e) => setError((e as Error).message))
          }
        >
          탭 닫기
        </button>
      </div>
      {error ? <div className="error small">{error}</div> : null}
      <img
        ref={img}
        className="browser-shot"
        src={`./api/browser/tabs/${encodeURIComponent(tab.browserId)}/view?f=${frame}`}
        alt={`${tab.title || tab.url} 화면`}
        draggable={false}
        onLoad={() => scheduleNext()}
        onError={() => scheduleNext(3000)}
        onClick={clickAt}
        onWheel={(e) => {
          e.preventDefault();
          void send({ kind: "scroll", deltaY: Math.round(e.deltaY * (img.current ? img.current.naturalWidth / img.current.getBoundingClientRect().width : 1)) });
        }}
      />
      <div className="browser-bar">
        <button type="button" className="button small" disabled={busy} onClick={() => void send({ kind: "scroll", deltaY: -600 })}>
          ▲ 위로
        </button>
        <button type="button" className="button small" disabled={busy} onClick={() => void send({ kind: "scroll", deltaY: 600 })}>
          ▼ 아래로
        </button>
        <form
          className="browser-url"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text) return;
            void send({ kind: "type", text }).then(() => setText(""));
          }}
        >
          <input value={text} aria-label="입력할 글자" placeholder="누른 칸에 입력할 글자" onChange={(e) => setText(e.target.value)} />
        </form>
        {KEYS.map((k) => (
          <button key={k} type="button" className="button small" disabled={busy} onClick={() => void send({ kind: "key", key: k })}>
            {k === "Backspace" ? "⌫" : k === "Escape" ? "Esc" : k}
          </button>
        ))}
      </div>
      <p className="muted small">
        화면을 누르면 그 자리를 누릅니다.{" "}
        {showAgent && tab.agentId && tab.hostId ? <a href={href({ page: "agent", hostId: tab.hostId, agentId: tab.agentId })}>이 탭을 연 에이전트</a> : null}
      </p>
    </div>
  );
}
