import { useCallback, useEffect, useRef, useState } from "react";
import { api, type BrowserHostView, type BrowserInput, type BrowserTab } from "../../api";
import { href } from "../../router";

const KEYS = ["Enter", "Tab", "Backspace", "Escape"] as const;

function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? "방금" : s < 3600 ? `${Math.round(s / 60)}분 전` : `${Math.round(s / 3600)}시간 전`;
}

/** The hub's own headless browser: on or off, the tabs agents opened, and a live view of one to watch or use by hand. */
export function BrowserHostLine({ open: openAtStart = false }: { open?: boolean }) {
  const [view, setView] = useState<BrowserHostView | null>(null);
  const [tabs, setTabs] = useState<BrowserTab[]>([]);
  const [open, setOpen] = useState(openAtStart);
  const [picked, setPicked] = useState<string | null>(null);
  const on = !!view && view.enabled && !view.problem;

  const loadTabs = useCallback(async () => {
    const r = await api.browserTabs().catch(() => null);
    if (r) setTabs(r.tabs);
  }, []);
  useEffect(() => {
    let live = true;
    const load = () => void api.browserHost().then((v) => live && setView(v)).catch(() => undefined);
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!open || !on) return;
    void loadTabs();
    const timer = setInterval(() => void loadTabs(), 4000);
    return () => clearInterval(timer);
  }, [open, on, loadTabs]);
  useEffect(() => {
    if (picked && !tabs.some((t) => t.browserId === picked)) setPicked(null);
  }, [tabs, picked]);

  if (!view) return null;
  const status = on ? (
    <>
      켜짐{view.mode === "remote" ? " (별도 브라우저 서버)" : ""} · 연결된 호스트 {view.hosts}곳 · 열린 탭 {view.tabs}개{view.allowPrivate ? " · 내부 주소 허용" : ""}
    </>
  ) : (
    view.problem ?? "꺼져 있습니다"
  );
  if (!on)
    return (
      <div className="browser-host muted small" data-browser-host="off">
        <strong>허브 브라우저</strong> {status}
      </div>
    );
  const tab = tabs.find((t) => t.browserId === picked) ?? null;
  return (
    <details className="browser-host browser-panel" data-browser-host="on" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <strong>허브 브라우저</strong> <span className="muted small">{status}</span>
      </summary>
      <div className="plugins-body">
        <p className="muted small browser-help">
          에이전트가 브라우저 도구를 쓰면 “agent-hub (헤드리스)”로 여기서 페이지가 열립니다. 탭을 누르면 화면을 보고 직접 누르거나 입력할 수 있습니다. 에이전트를 보관하면 그 에이전트의 탭은 닫히고, 30분 동안 안 쓴 탭도 닫힙니다.
        </p>
        {!tabs.length ? <div className="muted small">열린 탭이 없습니다.</div> : null}
        <div className="browser-tabs" role="list">
          {tabs.map((t) => (
            <button
              key={t.browserId}
              type="button"
              role="listitem"
              className={`browser-tab ${t.browserId === picked ? "on" : ""}`}
              aria-pressed={t.browserId === picked}
              onClick={() => setPicked(t.browserId === picked ? null : t.browserId)}
            >
              <strong>{t.title || t.url || "빈 탭"}</strong>
              <span className="muted small">
                {t.url} · {t.agentTitle ?? "에이전트 없음"}
                {t.hostLabel ? ` · ${t.hostLabel}` : ""} · {ago(t.usedAt)}
              </span>
            </button>
          ))}
        </div>
        {tab ? <TabViewer key={tab.browserId} tab={tab} onClosed={() => (setPicked(null), void loadTabs())} /> : null}
      </div>
    </details>
  );
}

function TabViewer({ tab, onClosed }: { tab: BrowserTab; onClosed: () => void }) {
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
        {tab.agentId && tab.hostId ? <a href={href({ page: "agent", hostId: tab.hostId, agentId: tab.agentId })}>이 탭을 연 에이전트</a> : null}
      </p>
    </div>
  );
}
