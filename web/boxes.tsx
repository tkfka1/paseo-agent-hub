import { createContext, useContext, useEffect, useRef, useState } from "react";
import { usePrefs, useStored } from "./hooks";

/**
 * Resizable boxes on a snapping grid (group boxes, workspace boxes). A box is `w` grid columns
 * wide and shows `h` cards before it scrolls. Boxes pack to the top-left (CSS grid, dense).
 * Sizes are kept per browser.
 */
export type BoxSize = { w: number; h: number };

type Grid = { cols: number; colWidth: number; gap: number };
const GridCtx = createContext<Grid>({ cols: 1, colWidth: 280, gap: 10 });

/** Measures how many 280px columns fit; wraps the boxes so they can snap to it. */
export function BoxGrid({ className, children }: { className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [grid, setGrid] = useState<Grid>({ cols: 1, colWidth: 280, gap: 10 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const gap = parseFloat(getComputedStyle(el).columnGap) || 10;
      const cols = Math.max(1, Math.floor((el.clientWidth + gap) / (280 + gap)));
      setGrid({ cols, gap, colWidth: (el.clientWidth - gap * (cols - 1)) / cols });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <GridCtx.Provider value={grid}>
      <div ref={ref} className={className} style={{ gridTemplateColumns: `repeat(${grid.cols}, minmax(0, 1fr))` }}>
        {children}
      </div>
    </GridCtx.Provider>
  );
}

export function useBoxSize(id: string): [BoxSize, (s: BoxSize | null) => void, Grid, boolean] {
  const [prefs] = usePrefs();
  const [sizes, setSizes] = useStored<Record<string, BoxSize>>("box-sizes", {});
  const grid = useContext(GridCtx);
  const saved = sizes[id];
  const size = { w: Math.min(saved?.w ?? 1, grid.cols), h: saved?.h ?? prefs.cardsVisible };
  const set = (s: BoxSize | null) => {
    const next = { ...sizes };
    if (s) next[id] = s;
    else delete next[id];
    setSizes(next);
  };
  return [size, set, grid, Boolean(saved)];
}

type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/**
 * Handles on every edge and corner. Dragging snaps the box to whole columns (left/right) and
 * whole cards (up/down); double-click resets it.
 */
export function ResizeHandles({ id, box }: { id: string; box: React.RefObject<HTMLElement | null> }) {
  const [size, setSize, grid] = useBoxSize(id);
  const [live, setLive] = useState<BoxSize | null>(null);
  const start = (edge: Edge) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const el = box.current;
    if (!el) return;
    const card = el.querySelector<HTMLElement>(".agent-card") ?? document.querySelector<HTMLElement>(".board .agent-card");
    const step = (card?.getBoundingClientRect().height ?? 140) + 8;
    const x0 = e.clientX;
    const y0 = e.clientY;
    // Start from what is on screen now (a box with one card is one card tall), not from the
    // default, so a small drag never makes the box jump.
    const list = el.querySelector<HTMLElement>(".card-list");
    const shown = list ? Math.max(1, Math.round((list.getBoundingClientRect().height + 8) / step)) : 0;
    const cols = Math.max(1, Math.round((el.getBoundingClientRect().width + grid.gap) / (grid.colWidth + grid.gap)));
    const base = { w: Math.min(grid.cols, cols), h: Math.min(12, shown) };
    let next = base;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      const dy = ev.clientY - y0;
      const sx = edge.includes("e") ? dx : edge.includes("w") ? -dx : 0;
      const sy = edge.includes("s") ? dy : edge.includes("n") ? -dy : 0;
      const w = Math.max(1, Math.min(grid.cols, base.w + Math.round(sx / (grid.colWidth + grid.gap))));
      const raw = base.h + Math.round(sy / step);
      // An empty box (0 cards tall) only grows once the drag reaches a whole card.
      const h = base.h === 0 && raw <= 0 ? next.h : Math.max(1, Math.min(12, raw));
      if ((w !== next.w || h !== next.h) && !(base.h === 0 && h === 0)) {
        next = { w, h };
        setLive(next);
        setSize(next);
      }
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("box-resizing");
      setLive(null);
    };
    document.body.classList.add("box-resizing");
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };
  const edges: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
  return (
    <>
      {edges.map((edge) => (
        <span
          key={edge}
          className={`box-handle h-${edge}`}
          onPointerDown={start(edge)}
          onDoubleClick={() => setSize(null)}
          aria-hidden="true"
          title="끌어서 크기 조절 · 더블클릭하면 원래대로"
        />
      ))}
      {live ? (
        <span className="box-size-hint" aria-hidden="true">
          {live.w}칸 × 카드 {live.h}개
        </span>
      ) : null}
    </>
  );
}
