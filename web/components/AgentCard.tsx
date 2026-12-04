import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { workspaceMapKey } from "../boards";
import { agentHref, currentOpen } from "../router";
import { BUCKET_LABEL, bucketOf, formatAgo, lastActivity, type Agent, type BoardGroup, type Boards, type Host } from "../types";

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
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const currentGroup = groups.find((g) => g.id === current);
  return (
    <div
      className="picker"
      ref={ref}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <button className={`picker-button ${currentGroup ? `c-${currentGroup.color}` : ""}`} onClick={() => setOpen(!open)} title="그룹 지정">
        {currentGroup ? currentGroup.name : inherited ? `${inherited} (자동)` : label} ▾
      </button>
      {open ? (
        <div className="picker-menu">
          {groups.map((g) => (
            <button
              key={g.id}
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
            <input value={creating} onChange={(e) => setCreating(e.target.value)} placeholder="+ 새 그룹 이름" />
          </form>
        </div>
      ) : null}
    </div>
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
}) {
  const own = boards.assign[`${agent.hostId}:a:${agent.id}`] ?? null;
  const subAttention = children.filter((c) => bucketOf(c) === "attention").length;
  const subRunning = children.filter((c) => bucketOf(c) === "running").length;
  const ref = { hostId: agent.hostId, agentId: agent.id };
  const open = currentOpen();
  const selected = open?.hostId === agent.hostId && open.agentId === agent.id;
  const go = () => (location.hash = agentHref(ref));
  return (
    <div
      className={`agent-card b-${bucketOf(agent)} ${compact ? "compact" : ""} ${selected ? "selected" : ""}`}
      role="link"
      tabIndex={0}
      onClick={go}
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
        <StatusPill agent={agent} />
        <span className="spacer" />
        <span className="muted small">{formatAgo(lastActivity(agent), now)}</span>
      </div>
      <a className="agent-card-title" href={agentHref(ref)} onClick={(e) => e.stopPropagation()}>
        {agent.title || "(제목 없음)"}
      </a>
      <div className="agent-card-meta muted small">
        {agent.provider}
        {agent.model ? ` · ${agent.model}` : ""}
        {context ? ` · ${context}` : ""}
      </div>
      {children.length ? (
        <div className="agent-card-subs">
          <div className="muted small">
            서브 에이전트 {children.length}
            {subRunning ? ` · 실행 중 ${subRunning}` : ""}
            {subAttention ? ` · 확인 필요 ${subAttention}` : ""}
          </div>
          {children.slice(0, compact ? 3 : 6).map((child) => (
            <a
              key={child.id}
              className="sub-chip"
              href={agentHref({ hostId: child.hostId, agentId: child.id })}
              onClick={(e) => e.stopPropagation()}
            >
              <i className={`dot ${bucketOf(child)}`} />
              <span>{child.title || "(제목 없음)"}</span>
            </a>
          ))}
          {children.length > (compact ? 3 : 6) ? <span className="muted small">외 {children.length - (compact ? 3 : 6)}개</span> : null}
        </div>
      ) : null}
      <div className="agent-card-foot">
        {showHost && host ? <span className="tag">{host.label}</span> : null}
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
