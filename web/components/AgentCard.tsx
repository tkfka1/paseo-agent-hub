import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMenuKeys } from "../a11y";
import { api } from "../api";
import { ProviderLogo } from "./ProviderLogo";
import { requestSummary } from "./Permission";
import { workspaceMapKey } from "../boards";
import { selection, useSelection } from "../selection";
import { usePrefs } from "../hooks";
import { agentHref, isOpen, openAgent, opensInTab } from "../router";
import { BUCKET_LABEL, bucketOf, formatAgo, lastActivity, turnTiming, type Agent, type BoardGroup, type Boards, type Host } from "../types";

export const DRAG_TYPE = "application/x-agent-hub-agent";

/** Small popover for choosing which of the user's groups something belongs to. */
export function GroupPicker({
  groups,
  current,
  inherited,
  onPick,
  label = "그룹",
}: {
  groups: BoardGroup[];
  current: string | null;
  inherited?: string | null;
  onPick: (groupId: string | null) => void;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number; maxHeight: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !menu.current?.contains(t)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    // The menu is fixed to the viewport, so it follows the button when the list scrolls.
    const follow = (e: Event) => {
      if (menu.current?.contains(e.target as Node)) return;
      setTick((t) => t + 1);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    window.addEventListener("resize", follow);
    document.addEventListener("scroll", follow, true);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("resize", follow);
      document.removeEventListener("scroll", follow, true);
    };
  }, [open]);
  const [tick, setTick] = useState(0);
  // Opens below the button when it fits, otherwise above; never outside the window.
  useLayoutEffect(() => {
    if (!open || !button.current) return setPos(null);
    const r = button.current.getBoundingClientRect();
    const h = menu.current?.offsetHeight ?? 0;
    const w = menu.current?.offsetWidth ?? 200;
    const gap = 4;
    const below = window.innerHeight - r.bottom - gap - 8;
    const above = r.top - gap - 8;
    const down = h <= below || below >= above;
    const room = Math.max(120, down ? below : above);
    const height = Math.min(h || room, room);
    setPos({
      top: down ? r.bottom + gap : r.top - gap - height,
      left: Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8)),
      maxHeight: room,
    });
  }, [open, groups.length, current, tick]);
  const currentGroup = groups.find((g) => g.id === current);
  useMenuKeys(open, menu, button, () => setOpen(false));
  return (
    <div
      className={`picker ${open ? "open" : ""}`}
      ref={ref}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button
        ref={button}
        type="button"
        className={`picker-button ${currentGroup ? `c-${currentGroup.color}` : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        title="그룹 지정"
      >
        {currentGroup ? currentGroup.name : inherited ? `${inherited} (자동)` : label} ▾
      </button>
      {open ? createPortal(
        <div
          ref={menu}
          className="picker-menu floating"
          role="menu"
          aria-label={label}
          style={pos ? { top: pos.top, left: pos.left, maxHeight: pos.maxHeight } : { visibility: "hidden", top: 0, left: 0 }}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
        >
          {groups.map((g) => (
            <button
              key={g.id}
              type="button"
              role="menuitemradio"
              aria-checked={g.id === current}
              className={g.id === current ? "active" : ""}
              onClick={() => {
                onPick(g.id);
                setOpen(false);
              }}
            >
              <i className={`swatch c-${g.color}`} /> {g.name}
            </button>
          ))}
          {current ? (
            <button
              type="button"
              role="menuitem"
              className="muted"
              onClick={() => {
                onPick(null);
                setOpen(false);
              }}
            >
              그룹에서 빼기
            </button>
          ) : null}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const name = creating.trim();
              if (!name) return;
              void api.addGroup(name).then((g) => onPick(g.id));
              setCreating("");
              setOpen(false);
            }}
          >
            <input value={creating} onChange={(e) => setCreating(e.target.value)} placeholder="+ 새 그룹 이름" aria-label="새 그룹 이름" />
          </form>
        </div>,
        document.body,
      ) : null}
    </div>
  );
}

/** Top-right of a card: how long it has been running, or how long the last turn took and when. */
function CardTime({ agent, now }: { agent: Agent; now: number }) {
  const t = turnTiming(agent, now);
  const ago = formatAgo(lastActivity(agent), now);
  if (!t) return <span className="muted small">{ago}</span>;
  return (
    <span className={`muted small card-time ${t.running ? "running" : ""}`} title={t.title}>
      {t.running ? `${t.title} · ${t.text}` : `${t.text} · ${ago}`}
    </span>
  );
}

export function StatusPill({ agent }: { agent: Agent }) {
  const bucket = bucketOf(agent);
  return (
    <span className={`pill ${bucket}`}>
      <i className={`dot ${bucket}`} />
      {agent.pendingPermissions.length ? `권한 요청 ${agent.pendingPermissions.length}` : BUCKET_LABEL[bucket]}
    </span>
  );
}

/** One agent as a card. Sub-agents are listed inside their parent. */
export function AgentCard({
  agent,
  children,
  now,
  host,
  showHost,
  context,
  boards,
  inheritedGroup,
  compact,
  workspaceTag,
}: {
  agent: Agent;
  children: Agent[];
  now: number;
  host?: Host;
  showHost: boolean;
  /** Second line under the title, e.g. the workspace name. */
  context?: string | null;
  boards: Boards;
  inheritedGroup?: string | null;
  compact?: boolean;
  /** Small workspace label in the footer, next to the host. */
  workspaceTag?: string | null;
}) {
  const own = boards.assign[`${agent.hostId}:a:${agent.id}`] ?? null;
  const subAttention = children.filter((c) => bucketOf(c) === "attention").length;
  const ref = { hostId: agent.hostId, agentId: agent.id };
  const selected = isOpen(ref);
  const sel = useSelection();
  const [{ showPreview }] = usePrefs();
  const key = `${agent.hostId}:${agent.id}`;
  const picked = sel.keys.has(key);
  const go = () => openAgent(ref);
  const note = boards.notes?.[key] ?? "";
  const preview = showPreview ? agent.preview : null;
  return (
    <div
      data-agent={key}
      className={`agent-card b-${bucketOf(agent)} ${compact ? "compact" : ""} ${selected ? "selected" : ""} ${picked ? "picked" : ""}`}
      role="link"
      tabIndex={0}
      onClick={(e) => {
        if (sel.active || e.metaKey || e.ctrlKey) {
          e.preventDefault();
          selection.toggle(key);
        } else go();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") go();
      }}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ hostId: agent.hostId, id: agent.id }));
        e.dataTransfer.effectAllowed = "move";
      }}
    >
      <div className="agent-card-top">
        {sel.active ? <span className={`pick-box ${picked ? "on" : ""}`} aria-hidden="true" /> : null}
        <StatusPill agent={agent} />
        <span className="spacer" />
        <CardTime agent={agent} now={now} />
      </div>
      <a
        className="agent-card-title"
        href={agentHref(ref, undefined, "replace")}
        onClick={(e) => {
          if (sel.active || e.metaKey || e.ctrlKey) e.preventDefault();
          else if (opensInTab()) (e.preventDefault(), e.stopPropagation(), openAgent(ref));
          else e.stopPropagation();
        }}
      >
        <ProviderLogo provider={agent.provider} />
        <span>{agent.title || "(제목 없음)"}</span>
      </a>
      <div className="agent-card-meta muted small">
        {agent.model ?? agent.provider}
        {context ? ` · ${context}` : ""}
      </div>
      {/* Fixed-height slot so every card is the same size: a waiting permission, else the memo and/or the last message. */}
      <div className={`agent-card-body ${note && preview ? "both" : ""}`}>
        {agent.pendingPermissions[0] ? (
          <CardPermission agent={agent} />
        ) : (
          <>
            {note ? (
              <p className="agent-card-note" title={note}>
                {note}
              </p>
            ) : null}
            {preview ? (
              <p className={`agent-card-preview ${preview.role}`}>
                {preview.role === "user" ? <span className="who">나</span> : null}
                {preview.text}
              </p>
            ) : null}
          </>
        )}
      </div>
      <div className={`agent-card-foot ${(showHost && host) || workspaceTag || subAttention || own || inheritedGroup || agent.queued?.length ? "" : "hover-only"}`}>
        {showHost && host ? <span className="tag">{host.label}</span> : null}
        {agent.queued?.length ? (
          <span className="tag queued-tag" title="작업이 끝나면 전달될 메시지">
            대기 {agent.queued.length}
          </span>
        ) : null}
        {workspaceTag ? (
          <span className="tag ws-tag" title={`워크스페이스: ${workspaceTag}`}>
            {workspaceTag}
          </span>
        ) : null}
        {subAttention ? (
          // Sub-agents are not listed, but one waiting for a permission must not be missed.
          <a
            className="tag warn"
            href={agentHref({ hostId: agent.hostId, agentId: children.find((c) => bucketOf(c) === "attention")!.id }, ref)}
            onClick={(e) => e.stopPropagation()}
          >
            서브 에이전트 확인 필요 {subAttention}
          </a>
        ) : null}
        <span className="spacer" />
        <GroupPicker
          groups={boards.groups}
          current={own}
          inherited={own ? null : inheritedGroup}
          onPick={(groupId) => void api.assign({ kind: "agent", hostId: agent.hostId, id: agent.id }, groupId)}
        />
      </div>
    </div>
  );
}

export function WorkspaceGroupPicker({ boards, hostId, workspaceId }: { boards: Boards; hostId: string; workspaceId: string }) {
  const current = boards.assign[workspaceMapKey(hostId, workspaceId)] ?? null;
  return (
    <GroupPicker
      groups={boards.groups}
      current={current}
      label="워크스페이스 그룹"
      onPick={(groupId) => void api.assign({ kind: "workspace", hostId, id: workspaceId }, groupId)}
    />
  );
}

/** The first waiting permission, answerable without opening the agent. Plans and questions open it instead. */
function CardPermission({ agent }: { agent: Agent }) {
  const request = agent.pendingPermissions[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const simple = request.kind === "tool" && !request.actions?.length;
  const answer = (behavior: "allow" | "deny") => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setBusy(true);
    setError(null);
    api
      .permission(agent.hostId, agent.id, { requestId: request.id, behavior })
      .catch((err) => (setError((err as Error).message), setBusy(false)));
  };
  return (
    <div className="card-permission" onClick={(e) => simple && e.stopPropagation()}>
      <span className="card-permission-text" title={requestSummary(request)}>
        {requestSummary(request)}
        {agent.pendingPermissions.length > 1 ? <span className="muted"> 외 {agent.pendingPermissions.length - 1}</span> : null}
      </span>
      {simple ? (
        <span className="card-permission-actions">
          <button type="button" className="button small primary" disabled={busy} onClick={answer("allow")}>
            허용
          </button>
          <button type="button" className="button small" disabled={busy} onClick={answer("deny")}>
            거절
          </button>
        </span>
      ) : (
        <span className="muted small">열어서 확인</span>
      )}
      {error ? <span className="error small">{error}</span> : null}
    </div>
  );
}
