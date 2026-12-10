import { useState } from "react";
import { api } from "../../api";
import { groupName, placementOf, workspaceLabel, type AgentNode } from "../../boards";
import { AgentCard } from "../../components/AgentCard";
import { BoxGrid } from "../../boxes";
import { GROUP_COLORS, agentKey, lastActivity, type Agent, type BoardGroup, type Boards, type Host, type Workspace } from "../../types";
import { CardProps, DropZone, CardSlot, BoxCards } from "./shared";
import { compareAgents, type CardSort } from "../../order";

// ---- 내 그룹 ----------------------------------------------------------------

export function GroupsView({
  showHidden,
  nodes,
  boards,
  byKey,
  wsById,
  hostById,
  cardProps,
  sort,
}: {
  sort: CardSort;
  showHidden: boolean;
  nodes: AgentNode[];
  boards: Boards;
  byKey: Map<string, Agent>;
  wsById: Map<string, Workspace>;
  hostById: Map<string, Host>;
  cardProps: CardProps;
}) {
  const buckets = new Map<string | null, Array<{ node: AgentNode; inherited: string | null }>>();
  for (const node of nodes) {
    const placement = placementOf(node.agent, boards, byKey);
    const key = placement?.groupId ?? null;
    const list = buckets.get(key) ?? [];
    list.push({ node, inherited: placement && placement.via !== "agent" ? groupName(boards.groups, placement.groupId) : null });
    buckets.set(key, list);
  }
  // Inside a box: 정렬 picks the order. "직접 정한 순서": cards the user placed keep their order;
  // others (new ones) go on top, newest first.
  for (const [groupId, list] of buckets) {
    if (sort !== "manual") {
      const cmp = compareAgents(sort);
      list.sort((a, b) => cmp(a.node.agent, b.node.agent));
      continue;
    }
    const order = boards.order?.[groupId ?? "unmapped"] ?? [];
    const rank = new Map(order.map((k, i) => [k, i]));
    list.sort((a, b) => {
      const ra = rank.get(agentKey(a.node.agent));
      const rb = rank.get(agentKey(b.node.agent));
      if (ra === undefined && rb === undefined) return lastActivity(b.node.agent).localeCompare(lastActivity(a.node.agent));
      if (ra === undefined) return -1;
      if (rb === undefined) return 1;
      return ra - rb;
    });
  }
  const unmapped = buckets.get(null) ?? [];

  const renderCards = (items: Array<{ node: AgentNode; inherited: string | null }>, groupId: string | null) =>
    items.map(({ node, inherited }) => {
      const ws = node.agent.workspaceId ? wsById.get(`${node.agent.hostId}:${node.agent.workspaceId}`) : undefined;
      const key = agentKey(node.agent);
      return (
        <CardSlot key={key} cardKey={key} groupId={groupId} keys={items.map((i) => agentKey(i.node.agent))} byKey={byKey} boards={boards}>
        <AgentCard
          key={agentKey(node.agent)}
          agent={node.agent}
          children={node.children}
          host={hostById.get(node.agent.hostId)}
          context={null}
          workspaceTag={workspaceLabel(ws, node.agent.cwd)}
          inheritedGroup={inherited}
          {...cardProps}
        />
        </CardSlot>
      );
    });


  return (
    <BoxGrid className="board-flow">
      {boards.groups.filter((g) => showHidden || !g.hidden).map((group) => (
        <GroupBoard
          key={group.id}
          group={group}
          groups={boards.groups}
          count={(buckets.get(group.id) ?? []).length}
        >
          {renderCards(buckets.get(group.id) ?? [], group.id)}
        </GroupBoard>
      ))}

      <DropZone groupId={null} className="board unmapped" boxId="g:unmapped">
        <div className="board-head">
          <strong>미분류</strong>
          <span className="muted">{unmapped.length}</span>
          <span className="spacer" />
        </div>
        <BoxCards boxId="g:unmapped">{renderCards(unmapped, null)}</BoxCards>
      </DropZone>
    </BoxGrid>
  );
}

export const GROUP_DRAG = "application/x-hub-group";

export function GroupBoard({
  group,
  groups,
  count,
  children,
}: {
  group: BoardGroup;
  groups: BoardGroup[];
  count: number;
  children: React.ReactNode[];
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(group.name);
  const [confirm, setConfirm] = useState(false);
  const [dropSide, setDropSide] = useState<"before" | "after" | null>(null);
  const moveHere = (dragged: string, side: "before" | "after") => {
    if (dragged === group.id) return;
    const ids = groups.map((g) => g.id).filter((id) => id !== dragged);
    const at = ids.indexOf(group.id) + (side === "after" ? 1 : 0);
    ids.splice(at, 0, dragged);
    void api.orderGroups(ids);
  };
  const nextColor = GROUP_COLORS[(GROUP_COLORS.indexOf(group.color) + 1) % GROUP_COLORS.length];
  return (
    <DropZone groupId={group.id} boxId={`g:${group.id}`} className={`board c-${group.color} ${group.hidden ? "is-hidden" : ""} ${dropSide ? `group-drop-${dropSide}` : ""}`}>
      <div
        className="board-head"
        draggable={!editing}
        title="끌어서 순서 바꾸기"
        onDragStart={(e) => {
          e.dataTransfer.setData(GROUP_DRAG, group.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes(GROUP_DRAG)) return;
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          setDropSide(e.clientX < r.left + r.width / 2 ? "before" : "after");
        }}
        onDragLeave={() => setDropSide(null)}
        onDrop={(e) => {
          const dragged = e.dataTransfer.getData(GROUP_DRAG);
          if (!dragged) return;
          e.preventDefault();
          e.stopPropagation();
          moveHere(dragged, dropSide ?? "before");
          setDropSide(null);
        }}
      >
        <button className={`swatch big c-${group.color}`} title="색 바꾸기" onClick={() => void api.updateGroup(group.id, { color: nextColor })} />
        {editing ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void api.updateGroup(group.id, { name }).then(() => setEditing(false));
            }}
          >
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setEditing(false)} />
          </form>
        ) : (
          <strong className="board-name" onDoubleClick={() => setEditing(true)} title="더블클릭해서 이름 바꾸기">
            {group.name}
          </strong>
        )}
        <span className="muted">{count}</span>
        <span className="spacer" />
        <div className="board-actions">
          <a className="icon" href={`#/new?group=${encodeURIComponent(group.id)}`} title="이 그룹에 새 에이전트" draggable={false}>
            +
          </a>
          <button
            className={`icon ${group.hidden ? "on" : ""}`}
            onClick={() => void api.updateGroup(group.id, { hidden: !group.hidden })}
            title={group.hidden ? "다시 보이기" : "그룹 숨기기 (에이전트도 함께 숨김)"}
            aria-label={group.hidden ? "다시 보이기" : "그룹 숨기기"}
            aria-pressed={!!group.hidden}
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {group.hidden ? (
                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
              ) : (
                <path d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4M6.6 6.6C3.9 8.4 2 12 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6M9.9 9.9a3 3 0 0 0 4.2 4.2" />
              )}
            </svg>
          </button>
          <button
            className="icon"
            onClick={() => {
              setName(group.name);
              setEditing(true);
            }}
            title="이름 바꾸기"
          >
            ✎
          </button>
          {confirm ? (
            <>
              <button className="button danger small" onClick={() => void api.removeGroup(group.id)}>
                그룹 삭제
              </button>
              <button className="button small" onClick={() => setConfirm(false)}>
                취소
              </button>
            </>
          ) : (
            <button className="icon" onClick={() => setConfirm(true)} title="그룹 삭제 (에이전트는 미분류로 돌아갑니다)">
              ✕
            </button>
          )}
        </div>
      </div>
      <BoxCards boxId={`g:${group.id}`}>{children}</BoxCards>
    </DropZone>
  );
}

export function NewGroupCard() {
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="button" onClick={() => setOpen(true)}>
        + 그룹
      </button>
    );
  return (
    <form
      className="new-group"
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && !name.trim() && setOpen(false)}
      onSubmit={(e) => {
        e.preventDefault();
        if (!name.trim()) return;
        void api.addGroup(name.trim());
        setName("");
        setOpen(false);
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && (setName(""), setOpen(false))}
        placeholder="그룹 이름"
      />
      <button className="button" disabled={!name.trim()}>
        추가
      </button>
    </form>
  );
}
