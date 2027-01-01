import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type BrowserInput, type BrowserTab } from "../api";
import { href } from "../router";

/** Keys sent as they are; anything else of one character is typed. */
const SPECIAL = new Set(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]);
const KEYS = ["Enter", "Tab", "Backspace", "Escape"] as const;

/**
 * One tab of the hub browser, used like a browser window: the page is laid out at the size it is shown
 * at, its picture refreshes about once a second, and clicks, typing, scrolling (wheel or drag) and the
 * address bar reach the page. "크게" fills the screen.
 */
export function TabViewer({ tab, onClosed, showAgent = true }: { tab: BrowserTab; onClosed: () => void; showAgent?: boolean }) {
  const [frame, setFrame] = useState(0);
  // The latest picture and the page size it was taken at (another viewer may have set a different size).
  const [shot, setShot] = useState<{ src: string; width: number; height: number } | null>(null);
  const [url, setUrl] = useState(tab.url);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const editingUrl = useRef(false);
  const next = useRef<number | null>(null);
  const typed = useRef("");
  const typeTimer = useRef<number | null>(null);
  const drag = useRef<{ x: number; y: number; moved: boolean; id: number } | null>(null);
  const sentSize = useRef("");
  // The size this viewer last asked the page to be.
  const wanted = useRef<{ width: number; height: number; mobile: boolean; scale: number } | null>(null);

  useEffect(() => {
    if (!editingUrl.current) setUrl(tab.url);
  }, [tab.url]);
  useEffect(
    () => () => {
      if (next.current) clearTimeout(next.current);
      if (typeTimer.current) clearTimeout(typeTimer.current);
    },
    [],
  );
  // The next picture is asked for when this one has arrived, so a slow link never piles requests up.
  const scheduleNext = (ms = 700) => {
    if (next.current) clearTimeout(next.current);
    next.current = window.setTimeout(() => {
      if (document.hidden) return scheduleNext(3000);
      setFrame((f) => f + 1);
    }, ms);
  };

  // Pictures are fetched (not an <img src>) so the page size they were taken at comes with them.
  useEffect(() => {
    let gone = false;
    let made: string | null = null;
    void fetch(`./api/browser/tabs/${encodeURIComponent(tab.browserId)}/view`, { credentials: "same-origin", cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const width = Number(r.headers.get("x-view-width")) || 0;
        const height = Number(r.headers.get("x-view-height")) || 0;
        const blob = await r.blob();
        if (gone) return;
        made = URL.createObjectURL(blob);
        const src = made;
        setShot((old) => {
          if (old) setTimeout(() => URL.revokeObjectURL(old.src), 1000);
          return { src, width, height };
        });
        made = null;
      })
      .catch(() => !gone && scheduleNext(3000));
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.browserId, frame]);
  useEffect(() => () => setShot((old) => (old && URL.revokeObjectURL(old.src), null)), [tab.browserId]);

  const send = async (action: BrowserInput) => {
    setError(null);
    try {
      await api.browserInput(tab.browserId, action);
      scheduleNext(120);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // The page takes the size of the area it is shown in (a narrow panel gets the site's narrow layout).
  useEffect(() => {
    const el = screen.current;
    if (!el) return;
    let timer: number | null = null;
    const fit = () => {
      const r = el.getBoundingClientRect();
      const width = Math.max(320, Math.min(2560, Math.round(r.width)));
      const height = Math.max(240, Math.min(2000, Math.round(r.height)));
      // On a phone the tab gets the phone version of sites and the screen's pixel density.
      const mobile = matchMedia("(pointer: coarse)").matches;
      const scale = Math.max(1, Math.min(2, Math.round(window.devicePixelRatio || 1)));
      const key = `${width}x${height}:${mobile}:${scale}`;
      if (key === sentSize.current || r.width < 50 || r.height < 50) return;
      sentSize.current = key;
      wanted.current = { width, height, mobile, scale };
      void send({ kind: "resize", width, height, mobile, scale });
    };
    const observer = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = window.setTimeout(fit, 250);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.browserId, big]);

  // Where on the page a point of the picture is. The picture keeps its shape inside the area (it may
  // be a frame from before a resize, or sized by another viewer), so the drawn part is worked out first.
  const pagePoint = (clientX: number, clientY: number) => {
    const el = img.current;
    if (!el || !el.naturalWidth) return null;
    const pw = shot?.width || el.naturalWidth;
    const ph = shot?.height || el.naturalHeight;
    const r = el.getBoundingClientRect();
    const k = Math.min(r.width / pw, r.height / ph);
    const left = r.left + (r.width - pw * k) / 2;
    const top = r.top; // drawn from the top (object-position: center top)
    const x = (clientX - left) / k;
    const y = (clientY - top) / k;
    if (x < 0 || y < 0 || x > pw || y > ph) return null;
    return { x: Math.round(x), y: Math.round(y), scale: 1 / k };
  };
  // Someone else (another window on this tab) set a different size: using it here takes it back.
  const claimSize = () => {
    const w = wanted.current;
    if (w && shot && (shot.width !== w.width || shot.height !== w.height)) void send({ kind: "resize", ...w });
  };

  // Typed characters go out together, a moment after the last one.
  const flushTyped = () => {
    const t = typed.current;
    typed.current = "";
    if (t) void send({ kind: "type", text: t });
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    if (SPECIAL.has(e.key)) {
      e.preventDefault();
      flushTyped();
      void send({ kind: "key", key: e.key });
    } else if (e.key.length === 1) {
      e.preventDefault();
      typed.current += e.key;
      if (typeTimer.current) clearTimeout(typeTimer.current);
      typeTimer.current = window.setTimeout(flushTyped, 150);
    }
  };

  const close = () =>
    void api
      .browserCloseTab(tab.browserId)
      .then(onClosed)
      .catch((e) => setError((e as Error).message));

  // Full screen is drawn at the top of the page, so nothing around the chat (a sliding sheet, a pane)
  // can clip or shift it.
  const view = (
    <div className={`browser-view${big ? " big" : ""}`} data-tab={tab.browserId}>
      <div className="browser-bar">
        <button type="button" className="button small" title="뒤로" aria-label="뒤로" onClick={() => void send({ kind: "back" })}>
          ←
        </button>
        <button type="button" className="button small" title="앞으로" aria-label="앞으로" onClick={() => void send({ kind: "forward" })}>
          →
        </button>
        <button type="button" className="button small" title="새로 고침" aria-label="새로 고침" onClick={() => void send({ kind: "reload" })}>
          ⟳
        </button>
        <form
          className="browser-url"
          onSubmit={(e) => {
            e.preventDefault();
            editingUrl.current = false;
            if (url.trim()) void send({ kind: "navigate", url: url.trim() });
            (document.activeElement as HTMLElement | null)?.blur();
          }}
        >
          <input value={url} aria-label="주소" inputMode="url" enterKeyHint="go" onFocus={(e) => ((editingUrl.current = true), e.target.select())} onBlur={() => (editingUrl.current = false)} onChange={(e) => setUrl(e.target.value)} />
        </form>
        <button type="button" className="button small" title={big ? "작게" : "화면 가득"} aria-label={big ? "작게" : "화면 가득"} aria-pressed={big} onClick={() => setBig(!big)}>
          {big ? "작게" : "크게"}
        </button>
        <button type="button" className="button small" title="탭 닫기" aria-label="탭 닫기" onClick={close}>
          ✕
        </button>
      </div>
      {error ? <div className="error small">{error}</div> : null}
      <div
        ref={screen}
        className="browser-screen"
        tabIndex={0}
        aria-label="페이지 화면 (누르고 입력할 수 있습니다)"
        onKeyDown={onKeyDown}
        onFocus={claimSize}
        onPaste={(e) => {
          const t = e.clipboardData.getData("text");
          if (t) (e.preventDefault(), void send({ kind: "type", text: t.slice(0, 2000) }));
        }}
        onWheel={(e) => {
          e.preventDefault();
          const p = pagePoint(e.clientX, e.clientY);
          void send({ kind: "scroll", deltaY: Math.round(e.deltaY * (p?.scale ?? 1)), deltaX: Math.round(e.deltaX * (p?.scale ?? 1)) });
        }}
      >
        {shot ? null : <div className="browser-wait muted small">화면을 불러오는 중…</div>}
        <img
          ref={img}
          className="browser-shot"
          src={shot?.src ?? "data:image/gif;base64,R0lGODlhAQABAAAAACw="}
          alt={`${tab.title || tab.url} 화면`}
          draggable={false}
          onLoad={() => shot && scheduleNext()}
          // A tap or click presses that point; a drag scrolls the page (fingers on a phone).
          onPointerDown={(e) => {
            screen.current?.focus({ preventScroll: true });
            drag.current = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || d.id !== e.pointerId) return;
            const dy = e.clientY - d.y;
            const dx = e.clientX - d.x;
            if (!d.moved && Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
            d.moved = true;
            if (Math.abs(dy) >= 24 || Math.abs(dx) >= 24) {
              const p = pagePoint(e.clientX, e.clientY);
              void send({ kind: "scroll", deltaY: Math.round(-dy * (p?.scale ?? 1)), deltaX: Math.round(-dx * (p?.scale ?? 1)) });
              d.y = e.clientY;
              d.x = e.clientX;
            }
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            if (!d || d.moved) return;
            const p = pagePoint(e.clientX, e.clientY);
            if (p) void send({ kind: "click", x: p.x, y: p.y });
          }}
          onPointerCancel={() => (drag.current = null)}
        />
      </div>
      <div className="browser-bar browser-keys">
        <form
          className="browser-url"
          onSubmit={(e) => {
            e.preventDefault();
            if (!text) return;
            void send({ kind: "type", text }).then(() => setText(""));
          }}
        >
          <input value={text} aria-label="입력할 글자" placeholder="한글·긴 글은 여기에 쓰고 Enter" enterKeyHint="send" onChange={(e) => setText(e.target.value)} />
        </form>
        {KEYS.map((k) => (
          <button key={k} type="button" className="button small" onClick={() => void send({ kind: "key", key: k })}>
            {k === "Backspace" ? "⌫" : k === "Escape" ? "Esc" : k}
          </button>
        ))}
        {showAgent && tab.agentId && tab.hostId ? (
          <a className="button small" href={href({ page: "agent", hostId: tab.hostId, agentId: tab.agentId })}>
            에이전트
          </a>
        ) : null}
      </div>
    </div>
  );
  return big ? createPortal(view, document.body) : view;
}
