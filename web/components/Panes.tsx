import { useEffect, useRef, useState } from "react";
import { DRAG_TYPE } from "./AgentCard";
import { AgentPage } from "../pages/AgentPage";
import { agentHref, closePaneHref, movePaneHref, type AgentRef } from "../router";

const PANE_TYPE = "application/x-agent-hub-pane";

const key = (r: AgentRef) => `${r.hostId}:${r.agentId}`;

/**
 * The right side of the shell: open agents side by side. Cards can be dropped here to open them,
 * and the left edge is a handle that resizes the list next to it.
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
  const strip = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [marker, setMarker] = useState<number | null>(null);

  /** Insert position for a pane dropped at screen x: before the first pane whose middle is right of x. */
  const indexAt = (x: number) => {
    const panes = [...(strip.current?.querySelectorAll<HTMLElement>("[data-pane]") ?? [])];
    const i = panes.findIndex((p) => {
      const r = p.getBoundingClientRect();
      return x < r.left + r.width / 2;
    });
    return i < 0 ? panes.length : i;
  };
  const previous = useRef<string[]>([]);

  // A newly opened pane gets highlighted and scrolled into view.
  useEffect(() => {
    const keys = open.map(key);
    const added = keys.find((k) => !previous.current.includes(k));
    previous.current = keys;
    if (!added) return;
    setFocus(added);
    strip.current?.querySelector(`[data-pane="${CSS.escape(added)}"]`)?.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    const timer = setTimeout(() => setFocus((f) => (f === added ? null : f)), 1200);
    return () => clearTimeout(timer);
  }, [open]);

  const startResize = (e: React.PointerEvent) => {
    if (listHidden) return;
    e.preventDefault();
    const shellLeft = (e.currentTarget.closest(".hk-shell") as HTMLElement).querySelector(".hk-main")!.getBoundingClientRect().left;
    const move = (ev: PointerEvent) => onResizeList(Math.round(ev.clientX - shellLeft));
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.body.classList.remove("resizing");
    };
    document.body.classList.add("resizing");
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
  };

  return (
    <section
      className={`panes ${over ? "drop-over" : ""}`}
      aria-label="열린 에이전트"
      onDragOver={(e) => {
        const types = e.dataTransfer.types;
        if (!types.includes(DRAG_TYPE) && !types.includes(PANE_TYPE)) return;
        e.preventDefault();
        setOver(true);
        setMarker(indexAt(e.clientX));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) {
          setOver(false);
          setMarker(null);
        }
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        setMarker(null);
        const at = indexAt(e.clientX);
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
      <div className="panes-bar">
        <button className="button small" onClick={onToggleList}>
          {listHidden ? "목록 보기" : "목록 접기"}
        </button>
        <span className="muted small">열린 창 {open.length}개</span>
        <span className="spacer" />
        {open.length > 1 ? (
          <a className="button small" href={closeAllHref()}>
            모두 닫기
          </a>
        ) : null}
      </div>
      <div className="panes-strip" ref={strip}>
        {open.map((ref, index) => (
          <div
            key={key(ref)}
            className={`pane-slot ${focus === key(ref) ? "flash" : ""} ${dragging === key(ref) ? "dragging" : ""} ${marker === index && over ? "drop-before" : ""} ${marker === open.length && index === open.length - 1 && over ? "drop-after" : ""}`}
            data-pane={key(ref)}
          >
            <AgentPage
              hostId={ref.hostId}
              agentId={ref.agentId}
              variant="pane"
              closeHref={closePaneHref(ref)}
              paneControls={
                open.length > 1 ? (
                  <>
                    <span
                      className="pane-grip"
                      draggable
                      title="끌어서 위치 옮기기"
                      aria-hidden="true"
                      onDragStart={(e) => {
                        e.dataTransfer.setData(PANE_TYPE, JSON.stringify(ref));
                        e.dataTransfer.effectAllowed = "move";
                        const pane = e.currentTarget.closest("[data-pane]") as HTMLElement | null;
                        if (pane) e.dataTransfer.setDragImage(pane, 24, 24);
                        setDragging(key(ref));
                      }}
                      onDragEnd={() => {
                        setDragging(null);
                        setMarker(null);
                        setOver(false);
                      }}
                    >
                      ⠿
                    </span>
                    <a className="icon" href={movePaneHref(ref, index - 1)} aria-label="왼쪽으로" aria-disabled={index === 0} hidden={index === 0}>
                      ←
                    </a>
                    <a className="icon" href={movePaneHref(ref, index + 1)} aria-label="오른쪽으로" hidden={index === open.length - 1}>
                      →
                    </a>
                  </>
                ) : null
              }
            />
          </div>
        ))}
      </div>
    </section>
  );
}

function closeAllHref(): string {
  return location.hash.split("?")[0] || "#/";
}
