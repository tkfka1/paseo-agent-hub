import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useStored } from "./hooks";

/**
 * The bottom-right widgets (메모, 즐겨찾기, 확인, 사용량) can be dragged anywhere by their header
 * and resized from the corner. "정렬" puts them all back in the row. Kept per device.
 */
export const WIDGETS = ["scratch", "favorites", "dock", "usage"] as const;
export type WidgetId = (typeof WIDGETS)[number];

interface Layout {
  /** Window position when dragged out of the row; null = in the row. */
  x: number | null;
  y: number | null;
  /** Chosen size; null = the widget's own size. */
  w: number | null;
  h: number | null;
}
const EMPTY: Layout = { x: null, y: null, w: null, h: null };
const key = (id: WidgetId) => `float-${id}`;
const MIN_W = 180;
const MIN_H = 90;
const EDGE = 8;

/** Stacking order: the widget touched last is on top. */
let topZ = 70;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, Math.max(lo, hi)));

/** True when any widget is out of the row or resized, so the 정렬 button is worth showing. */
export function anyArranged(): boolean {
  return WIDGETS.some((id) => {
    try {
      const l = JSON.parse(localStorage.getItem(`agent-hub:${key(id)}`) ?? "null") as Layout | null;
      return !!l && (l.x != null || l.w != null || l.h != null);
    } catch {
      return false;
    }
  });
}

/** Puts every widget back in the row at its own size. */
export function resetWidgets(): void {
  for (const id of WIDGETS) {
    try {
      localStorage.removeItem(`agent-hub:${key(id)}`);
      window.dispatchEvent(new CustomEvent("agent-hub:stored", { detail: `agent-hub:${key(id)}` }));
    } catch {
      /* storage unavailable */
    }
  }
}

/** Re-renders when any widget's layout changes (for the 정렬 button). */
export function useArranged(): boolean {
  const states = WIDGETS.map((id) => useStored<Layout>(key(id), EMPTY)[0]);
  return states.some((l) => l.x != null || l.w != null || l.h != null);
}

export function useFloating(id: WidgetId) {
  const [layout, setLayout] = useStored<Layout>(key(id), EMPTY);
  const ref = useRef<HTMLElement | null>(null);
  /** Set while a drag just ended, so the header's click (collapse) is skipped. */
  const dragged = useRef(false);
  const floating = layout.x != null && layout.y != null;
  const [z, setZ] = useState(70);
  const raise = () => setZ(++topZ);

  // Keep a floating widget on screen when the window shrinks.
  useEffect(() => {
    if (!floating) return;
    const fit = () => {
      const el = ref.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      const x = clamp(layout.x!, EDGE, window.innerWidth - r.width - EDGE);
      const y = clamp(layout.y!, EDGE, window.innerHeight - r.height - EDGE);
      if (x !== layout.x || y !== layout.y) setLayout({ ...layout, x, y });
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [floating, layout.x, layout.y, layout.w, layout.h]);

  /** Pointer-down on the header: a drag past 4px takes the widget out of the row. */
  const onHeadPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !ref.current) return;
    raise();
    // Buttons inside the header (close, etc.) keep working; the header itself may be a button.
    const inner = (e.target as HTMLElement).closest("button, a, input, textarea");
    if (inner && inner !== e.currentTarget) return;
    const start = { x: e.clientX, y: e.clientY };
    const rect = ref.current.getBoundingClientRect();
    let moving = false;
    const head = e.currentTarget;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - start.x;
      const dy = ev.clientY - start.y;
      if (!moving && Math.hypot(dx, dy) < 4) return;
      if (!moving) {
        moving = true;
        head.setPointerCapture(ev.pointerId);
        document.body.dataset.widgetDrag = "1";
      }
      setLayout({
        ...layout,
        x: clamp(rect.left + dx, EDGE, window.innerWidth - rect.width - EDGE),
        y: clamp(rect.top + dy, EDGE, window.innerHeight - rect.height - EDGE),
        // Out of the row a widget loses its flex width; keep the width it had.
        w: layout.w ?? (head.tagName === "BUTTON" && head.classList.contains("scratch-chip") ? null : Math.round(rect.width)),
        h: layout.h,
      });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      delete document.body.dataset.widgetDrag;
      if (moving) {
        dragged.current = true;
        setTimeout(() => (dragged.current = false), 0);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  /** Corner grip: resize. Double-click goes back to the widget's own size. */
  const onGripPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || !ref.current) return;
    raise();
    e.preventDefault();
    e.stopPropagation();
    const el = ref.current;
    const rect = el.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.dataset.widgetDrag = "1";
    // In the row the widget grows up and left (it is anchored bottom-right); floating it grows down and right.
    const sign = floating ? 1 : -1;
    const move = (ev: PointerEvent) => {
      const w = clamp(rect.width + sign * (ev.clientX - start.x), MIN_W, floating ? window.innerWidth - rect.left - EDGE : window.innerWidth - 2 * EDGE);
      const h = clamp(rect.height + sign * (ev.clientY - start.y), MIN_H, floating ? window.innerHeight - rect.top - EDGE : window.innerHeight - 2 * EDGE);
      setLayout({ ...layout, w: Math.round(w), h: Math.round(h) });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      delete document.body.dataset.widgetDrag;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const style: CSSProperties = {
    ...(layout.w != null ? { width: layout.w, flexBasis: layout.w, maxWidth: "none" } : {}),
    ...(layout.h != null ? { height: layout.h, maxHeight: "none" } : {}),
    ...(floating ? { position: "fixed", left: layout.x!, top: layout.y!, right: "auto", bottom: "auto", zIndex: z } : {}),
  };

  return {
    ref: (el: HTMLElement | null) => void (ref.current = el),
    floating,
    sized: layout.h != null,
    style,
    /** Spread on the header. */
    headProps: {
      onPointerDown: onHeadPointerDown,
      onClickCapture: (e: ReactMouseEvent) => {
        if (dragged.current) (e.preventDefault(), e.stopPropagation());
      },
      "data-drag-handle": "",
      title: "끌어서 옮기기",
    },
    /** The corner grip element. */
    grip: (
      <span
        className="widget-grip"
        role="separator"
        aria-label="크기 조절 (두 번 눌러 원래 크기)"
        title="끌어서 크기 조절 · 두 번 눌러 원래 크기"
        onPointerDown={onGripPointerDown}
        onDoubleClick={() => setLayout({ ...layout, w: null, h: null })}
      />
    ),
  };
}
