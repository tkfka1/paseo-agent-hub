import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DRAG_TYPE } from "./AgentCard";
import { AgentPage } from "../pages/AgentPage";
import { agentHref, closePaneHref, movePaneHref, type AgentRef } from "../router";

export const PANE_TYPE = "application/x-agent-hub-pane";
const MIN_PANE = 380;
const key = (r: AgentRef) => `${r.hostId}:${r.agentId}`;

/** Columns for n panes in a given width: as many as fit, then balanced so rows are even. */
function columnsFor(n: number, width: number): number {
  const fit = Math.max(1, Math.floor(width / MIN_PANE));
  const max = Math.min(n, fit, 3);
  const rows = Math.ceil(n / max);
  return Math.ceil(n / rows);
}

type Drop = { index: number; target: string | null; side: "before" | "after" };

/**
 * Open agents on the right, tiled by count. Everything moves by dragging:
 * a pane header reorders panes, a card dropped here opens at that spot,
 * a pane dropped on the list closes it, and the left edge resizes the list.
 */
export function Panes({
  open,
  listHidden,
  onToggleList,
  onResizeList,
}: {
  open: AgentRef[];
  listHidden: boolean;
  onToggleList: () => void;
  onResizeList: (width: number) => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1200);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const previous = useRef<string[]>([]);

  useLayoutEffect(() => {
    const el = grid.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const keys = open.map(key);
    const added = keys.find((k) => !previous.current.includes(k));
    previous.current = keys;
    if (!added) return;
    setFocus(added);
    const timer = setTimeout(() => setFocus((f) => (f === added ? null : f)), 1200);
    return () => clearTimeout(timer);
  }, [open]);

  // A pane dropped on the list closes.
  useEffect(() => {
    const main = document.querySelector<HTMLElement>(".hk-main");
    if (!main) return;
    const over = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes(PANE_TYPE)) return;
      e.preventDefault();
      main.classList.add("close-target");
    };
    const leave = (e: DragEvent) => {
      if (!main.contains(e.relatedTarget as Node)) main.classList.remove("close-target");
    };
    const dropped = (e: DragEvent) => {
      main.classList.remove("close-target");
      const data = e.dataTransfer?.getData(PANE_TYPE);
      if (!data) return;
      e.preventDefault();
      e.stopPropagation();
      location.hash = closePaneHref(JSON.parse(data));
    };
    main.addEventListener("dragover", over);
    main.addEventListener("dragleave", leave);
    main.addEventListener("drop", dropped, true);
    return () => {
      main.removeEventListener("dragover", over);
      main.removeEventListener("dragleave", leave);
      main.removeEventListener("drop", dropped, true);
    };
  }, []);

  /** Where something dropped at (x, y) goes: before or after the pane under the pointer. */
  const dropAt = (x: number, y: number): Drop => {
    const slot = (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>("[data-pane]");
    if (!slot) return { index: open.length, target: null, side: "after" };
    const index = open.findIndex((r) => key(r) === slot.dataset.pane);
    const r = slot.getBoundingClientRect();
    const after = x > r.left + r.width / 2;
    return { index: after ? index + 1 : index, target: slot.dataset.pane ?? null, side: after ? "after" : "before" };
  };

  const startResize = (e: React.PointerEvent) => {
    if (listHidden) return;
    e.preventDefault();
    const left = document.querySelector(".hk-main")!.getBoundingClientRect().left;
    const move = (ev: PointerEvent) => onResizeList(Math.round(ev.clientX - left));
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
    };
    document.body.classList.add("resizing");
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };

  const columns = columnsFor(open.length, width);

  return (
    <section
      className={`panes ${drop ? "drop-over" : ""}`}
      aria-label="열린 에이전트"
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        if (!types.includes(DRAG_TYPE) && !types.includes(PANE_TYPE)) return;
        e.preventDefault();
        setDrop(dropAt(e.clientX, e.clientY));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrop(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        const at = dropAt(e.clientX, e.clientY).index;
        setDrop(null);
        try {
          const pane = e.dataTransfer.getData(PANE_TYPE);
          if (pane) {
            const ref = JSON.parse(pane) as AgentRef;
            const from = open.findIndex((r) => key(r) === key(ref));
            location.hash = movePaneHref(ref, at > from ? at - 1 : at);
            return;
          }
          const { hostId, id } = JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
          location.hash = agentHref({ hostId, agentId: id });
          location.hash = movePaneHref({ hostId, agentId: id }, at);
        } catch {
          /* not something we know */
        }
      }}
    >
      <div className="panes-handle" onPointerDown={startResize} role="separator" aria-orientation="vertical" aria-label="목록 폭 조절" />
      <div className="panes-edge">
        <button
          type="button"
          className="edge-tab"
          onClick={onToggleList}
          title={listHidden ? "목록 보기" : "목록 접기"}
          aria-label={listHidden ? "목록 보기" : "목록 접기"}
          aria-pressed={listHidden}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d={listHidden ? "m9 6 6 6-6 6" : "m15 6-6 6 6 6"} />
          </svg>
        </button>
        {open.length > 1 ? (
          <a className="edge-tab" href={location.hash.split("?")[0] || "#/"} title="창 모두 닫기" aria-label="창 모두 닫기">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </a>
        ) : null}
      </div>
      <div className="panes-grid" ref={grid} style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {open.map((ref, index) => {
          const k = key(ref);
          // The last pane fills what is left of its row, so no hole remains.
          const remainder = open.length % columns;
          const span = index === open.length - 1 && remainder ? columns - remainder + 1 : 1;
          const marker = drop && drop.target === k ? `drop-${drop.side}` : "";
          return (
            <div
              key={k}
              data-pane={k}
              style={span > 1 ? { gridColumn: `span ${span}` } : undefined}
              className={`pane-slot ${focus === k ? "flash" : ""} ${dragging === k ? "dragging" : ""} ${marker}`}
              // The header is the handle: dragging starts there, but not from its buttons or the name field.
              onPointerDown={(e) => {
                const t = e.target as HTMLElement;
                const handle = t.closest(".agent-head") && !t.closest("button, a, input, textarea, select");
                e.currentTarget.draggable = Boolean(handle);
              }}
              onDragStart={(e) => {
                if (!(e.currentTarget.draggable && e.target === e.currentTarget)) return;
                e.dataTransfer.setData(PANE_TYPE, JSON.stringify(ref));
                e.dataTransfer.effectAllowed = "move";
                setDragging(k);
              }}
              onDragEnd={(e) => {
                e.currentTarget.draggable = false;
                setDragging(null);
                setDrop(null);
                document.querySelector(".hk-main")?.classList.remove("close-target");
              }}
            >
              <AgentPage hostId={ref.hostId} agentId={ref.agentId} variant="pane" closeHref={closePaneHref(ref)} />
            </div>
          );
        })}
      </div>
    </section>
  );
}
