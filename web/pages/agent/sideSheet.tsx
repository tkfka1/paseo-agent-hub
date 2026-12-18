import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Agent } from "../../types";
import { AgentMenuItems, AutoAcceptChip, ModeItems, MoreIcon, StarButton } from "./controls";
import { SubagentsChip } from "./subagents";

interface Action {
  key: string;
  label: string;
  icon: ReactNode;
  on?: boolean;
  run: () => void;
}

/**
 * Phone: the header's buttons (mode, memo, files, terminal, star, 더 보기) take a second row and
 * crowd the title. Instead a ⋯ at the end of the title row opens a sheet from the right with all of
 * them, labelled and finger-sized. Closes on a tap outside, ✕, a swipe to the right, or a choice.
 */
export function AgentSideSheet({ hostId, agentId, agent, favorite, actions, onArchived }: { hostId: string; agentId: string; agent: Agent; favorite: boolean; actions: Action[]; onArchived: () => void }) {
  const [open, setOpen] = useState(false);
  const [dx, setDx] = useState(0);
  const start = useRef<number | null>(null);
  const close = () => setOpen(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("hashchange", close);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("hashchange", close);
    };
  }, [open]);
  return (
    <>
      <button type="button" className="pane-icon agent-more-phone" aria-label="메뉴" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
        <MoreIcon />
      </button>
      {open ? (
        <div className="side-backdrop" onClick={close}>
          <aside
            className="side-sheet"
            role="dialog"
            aria-label="에이전트 메뉴"
            style={dx ? { transform: `translateX(${dx}px)`, transition: "none" } : undefined}
            onClick={(e) => e.stopPropagation()}
            onTouchStart={(e) => (start.current = e.touches[0].clientX)}
            onTouchMove={(e) => start.current != null && setDx(Math.max(0, e.touches[0].clientX - start.current))}
            onTouchEnd={() => {
              if (dx > 80) close();
              start.current = null;
              setDx(0);
            }}
          >
            <div className="side-head">
              <strong>메뉴</strong>
              <span className="spacer" />
              <button type="button" className="pane-icon" onClick={close} aria-label="닫기">
                ✕
              </button>
            </div>
            <div className="side-body">
              <div className="side-actions">
                {actions.map((a) => (
                  <button key={a.key} type="button" className={`side-action ${a.on ? "on" : ""}`} aria-pressed={a.on} onClick={() => (a.run(), close())}>
                    {a.icon}
                    <span>{a.label}</span>
                  </button>
                ))}
                <div className="side-action star-action">
                  <StarButton hostId={hostId} agentId={agentId} on={favorite} />
                  <span>{favorite ? "즐겨찾기됨" : "즐겨찾기"}</span>
                </div>
              </div>
              <div className="side-chips">
                <AutoAcceptChip agent={agent} />
                <SubagentsChip agent={agent} />
              </div>
              <div className="agent-menu-list side-list" role="menu" aria-label="권한 모드">
                <ModeItems hostId={hostId} agent={agent} onDone={() => undefined} />
              </div>
              <div className="agent-menu-list side-list" role="menu" aria-label="더 보기">
                <AgentMenuItems hostId={hostId} agentId={agentId} agent={agent} onArchived={onArchived} onDone={close} />
              </div>
            </div>
          </aside>
        </div>
      ) : null}
    </>
  );
}
