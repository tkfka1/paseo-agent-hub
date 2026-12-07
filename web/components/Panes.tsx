import { useEffect, useRef, useState } from "react";
import { DRAG_TYPE } from "./AgentCard";
import { AgentPage } from "../pages/AgentPage";
import { ToolPane } from "./ToolPane";
import { agentHref, closePaneHref, dropHref, resizeHref, type AgentRef } from "../router";
import type { LayoutNode, Zone } from "../layout";

export const PANE_TYPE = "application/x-agent-hub-pane";
const key = (r: AgentRef) => `${r.hostId}:${r.agentId}${r.tool ? `:${r.tool}` : ""}`;

/** Which part of a pane the pointer is over: an edge (split that way) or the middle (replace). */
function zoneAt(rect: DOMRect, x: number, y: number): Zone {
  const fx = (x - rect.left) / rect.width;
  const fy = (y - rect.top) / rect.height;
  const edges: Array<[Zone, number]> = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  const [zone, d] = edges.sort((a, b) => a[1] - b[1])[0];
  return d < 0.28 ? zone : "center";
}

const ZONE_HINT: Record<Zone, string> = {
  left: "왼쪽에 나란히",
  right: "오른쪽에 나란히",
  top: "위에 쌓기",
  bottom: "아래에 쌓기",
  center: "이 창과 바꾸기",
};

function readDragged(e: React.DragEvent): AgentRef | null {
  try {
    const pane = e.dataTransfer.getData(PANE_TYPE);
    if (pane) return JSON.parse(pane) as AgentRef;
    const card = e.dataTransfer.getData(DRAG_TYPE);
    if (card) {
      const { hostId, id } = JSON.parse(card);
      return { hostId, agentId: id };
    }
  } catch {
    /* not ours */
  }
  return null;
}

/**
 * Open agents on the right as a split layout. Drag a card or a pane header onto a pane:
 * an edge splits that pane in that direction, the middle replaces it (two panes trade places).
 * Dividers resize; a pane dropped on the list closes; the left edge resizes the list.
 */
export function Panes({
  open,
  layout,
  listHidden,
  onToggleList,
  onResizeList,
}: {
  open: AgentRef[];
  layout: LayoutNode;
  listHidden: boolean;
  onToggleList: () => void;
  onResizeList: (width: number) => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const previous = useRef<string[]>([]);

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

  const renderNode = (node: LayoutNode, path: number[]): React.ReactNode => {
    if (node.t === "p") {
      const ref = open[node.i];
      if (!ref) return null;
      return <PaneSlot key={key(ref)} ref_={ref} focus={focus === key(ref)} dragging={dragging === key(ref)} onDragging={setDragging} />;
    }
    return <SplitView key={path.join(".") || "root"} node={node} path={path} renderChild={(c, k) => renderNode(c, [...path, k])} />;
  };

  return (
    <section
      className="panes"
      aria-label="열린 에이전트"
      onDragOver={(e) => {
        // Between panes (gaps, dividers) a card still opens, on the right.
        const types = e.dataTransfer.types;
        if (types.includes(DRAG_TYPE)) e.preventDefault();
      }}
      onDrop={(e) => {
        const dragged = readDragged(e);
        if (!dragged || e.dataTransfer.types.includes(PANE_TYPE)) return;
        e.preventDefault();
        location.hash = agentHref(dragged);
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
      <div className="panes-root">{renderNode(layout, [])}</div>
    </section>
  );
}

/** A row or column of children with draggable dividers between them. */
function SplitView({ node, path, renderChild }: { node: Extract<LayoutNode, { t: "s" }>; path: number[]; renderChild: (c: LayoutNode, k: number) => React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState<number[] | null>(null);
  const sizes = live ?? node.w ?? node.c.map(() => 100 / node.c.length);
  const row = node.d === "r";
  const startDrag = (k: number) => (e: React.PointerEvent) => {
    e.preventDefault();
    const el = box.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const total = row ? rect.width : rect.height;
    const start = row ? e.clientX : e.clientY;
    const base = [...sizes];
    const pair = base[k] + base[k + 1];
    const min = Math.min(pair / 2, (220 / total) * 100);
    let next = base;
    const move = (ev: PointerEvent) => {
      const delta = (((row ? ev.clientX : ev.clientY) - start) / total) * 100;
      const a = Math.max(min, Math.min(pair - min, base[k] + delta));
      next = base.map((x, j) => (j === k ? a : j === k + 1 ? pair - a : x));
      setLive(next);
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing", "resizing-row");
      setLive(null);
      location.replace(resizeHref(path, next));
    };
    document.body.classList.add("resizing", row ? "resizing" : "resizing-row");
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };
  return (
    <div ref={box} className={`split ${row ? "split-row" : "split-col"}`}>
      {node.c.map((child, k) => (
        <div key={k} className="split-cell" style={{ flexGrow: sizes[k], flexBasis: 0 }}>
          {renderChild(child, k)}
          {k < node.c.length - 1 ? (
            <div
              className={`split-divider ${row ? "v" : "h"}`}
              role="separator"
              aria-orientation={row ? "vertical" : "horizontal"}
              aria-label="창 크기 조절"
              onPointerDown={startDrag(k)}
              onDoubleClick={() => location.replace(resizeHref(path, node.c.map(() => 100 / node.c.length)))}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

function PaneSlot({ ref_, focus, dragging, onDragging }: { ref_: AgentRef; focus: boolean; dragging: boolean; onDragging: (k: string | null) => void }) {
  const [zone, setZone] = useState<Zone | null>(null);
  const k = key(ref_);
  return (
    <div
      data-pane={k}
      className={`pane-slot ${focus ? "flash" : ""} ${dragging ? "dragging" : ""}`}
      // The header is the handle: dragging starts there, but not from its buttons or the name field.
      onPointerDown={(e) => {
        const t = e.target as HTMLElement;
        const handle = t.closest(".agent-head") && !t.closest("button, a, input, textarea, select");
        e.currentTarget.draggable = Boolean(handle);
      }}
      onDragStart={(e) => {
        if (!(e.currentTarget.draggable && e.target === e.currentTarget)) return;
        e.dataTransfer.setData(PANE_TYPE, JSON.stringify(ref_));
        e.dataTransfer.effectAllowed = "move";
        onDragging(k);
      }}
      onDragEnd={(e) => {
        e.currentTarget.draggable = false;
        onDragging(null);
        document.querySelector(".hk-main")?.classList.remove("close-target");
      }}
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        if (!types.includes(DRAG_TYPE) && !types.includes(PANE_TYPE)) return;
        if (dragging) return; // over itself
        e.preventDefault();
        e.stopPropagation();
        setZone(zoneAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setZone(null);
      }}
      onDrop={(e) => {
        // Read the zone from the drop point itself; the last dragover may not have rendered yet.
        const where = zoneAt(e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
        setZone(null);
        const dragged = readDragged(e);
        if (!dragged || dragging) return;
        e.preventDefault();
        e.stopPropagation();
        location.hash = dropHref(dragged, ref_, where);
      }}
    >
      {ref_.tool ? (
        <ToolPane ref_={ref_} tool={ref_.tool} />
      ) : (
        <AgentPage hostId={ref_.hostId} agentId={ref_.agentId} variant="pane" closeHref={closePaneHref(ref_)} />
      )}
      {zone ? (
        <div className={`drop-zone zone-${zone}`} aria-hidden="true">
          <span>{ZONE_HINT[zone]}</span>
        </div>
      ) : null}
    </div>
  );
}
