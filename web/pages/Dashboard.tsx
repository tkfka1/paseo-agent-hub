import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { selection, useSelection } from "../selection";
import { groupName, nest, placementOf, workspaceLabel, type AgentNode } from "../boards";
import { ProviderLogo } from "../components/ProviderLogo";
import { AgentCard, DRAG_TYPE, WorkspaceGroupPicker } from "../components/AgentCard";
import { useNow, usePrefs, useStored } from "../hooks";
import { BoxGrid, ResizeHandles, useBoxSize } from "../boxes";
import { dropIndex } from "../order";
import { useLive } from "../live";
import { href, type View, openAgent } from "../router";
import {
  BUCKETS,
  BUCKET_LABEL,
  GROUP_COLORS,
  agentKey,
  bucketOf,
  formatAgo,
  lastActivity,
  type Agent,
  type BoardGroup,
  type Boards,
  type Bucket,
  type Host,
  type Workspace,
} from "../types";

const TOUCH = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;


interface Filters {
  status: Bucket | "all";
  host: string | null;
  provider: string | null;
  /** `${hostId}:${workspaceId}` */
  workspace: string | null;
}

const DEFAULT_FILTERS: Filters = { status: "all", host: null, provider: null, workspace: null };

let notesForSearch: Record<string, string> = {};
function matches(agent: Agent, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return [agent.title, agent.provider, agent.model, agent.cwd, notesForSearch[`${agent.hostId}:${agent.id}`]].some((v) =>
    v?.toLowerCase().includes(needle),
  );
}

function byPriority(a: AgentNode, b: AgentNode): number {
  return (
    BUCKETS.indexOf(bucketOf(a.agent)) - BUCKETS.indexOf(bucketOf(b.agent)) ||
    lastActivity(b.agent).localeCompare(lastActivity(a.agent))
  );
}

/** A card passes the filters if the agent itself or one of its sub-agents does. */
function nodeMatches(node: AgentNode, status: Bucket | "all", search: string): boolean {
  const all = [node.agent, ...node.children];
  return (status === "all" || all.some((a) => bucketOf(a) === status)) && all.some((a) => matches(a, search));
}

function readDrop(e: React.DragEvent): { hostId: string; id: string } | null {
  try {
    return JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
  } catch {
    return null;
  }
}

export function Dashboard({ view }: { view: View }) {
  const { hosts, agents, workspaces, boards, connected } = useLive();
  notesForSearch = boards.notes ?? {};
  const sel = useSelection();
  const now = useNow();
  const [filters, setFilters] = useStored("dashboard2", DEFAULT_FILTERS);
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [showHidden, setShowHidden] = useStored("groups-show-hidden", { on: false });
  const hiddenGroups = boards.groups.filter((g) => g.hidden).length;
  const set = (patch: Partial<Filters>) => setFilters({ ...filters, ...patch });

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const wsById = useMemo(() => new Map(workspaces.map((w) => [`${w.hostId}:${w.id}`, w])), [workspaces]);
  const byKey = useMemo(() => new Map(agents.map((a) => [agentKey(a), a])), [agents]);
  const multiHost = hosts.length > 1;

  const scoped = agents.filter(
    (a) =>
      (!filters.host || a.hostId === filters.host) &&
      (!filters.provider || a.provider === filters.provider) &&
      (!filters.workspace || `${a.hostId}:${a.workspaceId}` === filters.workspace),
  );
  // Workspaces that have live agents, newest title first; the filter only lists those.
  const workspaceOptions = useMemo(() => {
    const used = new Set(agents.filter((a) => a.workspaceId && (!filters.host || a.hostId === filters.host)).map((a) => `${a.hostId}:${a.workspaceId}`));
    return workspaces
      .filter((w) => used.has(`${w.hostId}:${w.id}`))
      .map((w) => ({ key: `${w.hostId}:${w.id}`, label: `${workspaceLabel(w, w.directory)}${multiHost && !filters.host ? ` · ${hostById.get(w.hostId)?.label ?? ""}` : ""}` }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [agents, workspaces, filters.host, multiHost, hostById]);
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, scoped.filter((a) => bucketOf(a) === b).length])) as Record<Bucket, number>;
  const nodes = nest(scoped)
    .filter((n) => nodeMatches(n, filters.status, search))
    .sort(byPriority);
  const providers = [...new Set(agents.filter((a) => !filters.host || a.hostId === filters.host).map((a) => a.provider))].sort();

  if (connected && hosts.length === 0) {
    return (
      <div className="empty-state">
        <h2>연결된 Paseo가 없습니다</h2>
        <p>Paseo 서버를 추가하세요.</p>
        <a className="button primary" href={href({ page: "hosts" })}>
          호스트 추가
        </a>
      </div>
    );
  }

  const cardProps = { now, boards, showHost: multiHost };

  return (
    <div className={`page wide ${sel.active ? "bulk-on" : ""}`}>
      <div className="page-header">
        <div>
          <h1>{view === "groups" ? "그룹" : "워크스페이스"}</h1>
          <p className="muted">
            호스트 {hosts.length}개 · 에이전트 {scoped.length}개
          </p>
        </div>
        {view === "groups" ? (
          <div className="page-actions">
            {hiddenGroups ? (
              <button type="button" className="link-btn small" aria-pressed={showHidden.on} onClick={() => setShowHidden({ on: !showHidden.on })}>
                {showHidden.on ? "숨긴 그룹 가리기" : `숨긴 그룹 ${hiddenGroups}개 보기`}
              </button>
            ) : null}
            <NewGroupCard />
          </div>
        ) : null}
      </div>

      <div className="cards">
        {BUCKETS.map((bucket) => (
          <button
            key={bucket}
            className={`card bucket-${bucket} ${filters.status === bucket ? "active" : ""}`}
            onClick={() => set({ status: filters.status === bucket ? "all" : bucket })}
          >
            <span className="card-label">
              <i className={`dot ${bucket}`} />
              {BUCKET_LABEL[bucket]}
            </span>
            <span className="card-count">{counts[bucket]}</span>
          </button>
        ))}
      </div>

      <div className="toolbar">
        <input className="search" placeholder="검색" value={search} onChange={(e) => setSearch(e.target.value)} />
        {multiHost ? (
          <select value={filters.host ?? ""} onChange={(e) => set({ host: e.target.value || null, provider: null, workspace: null })}>
            <option value="">모든 호스트</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        ) : null}
        <select value={filters.workspace ?? ""} onChange={(e) => set({ workspace: e.target.value || null })} aria-label="워크스페이스">
          <option value="">모든 워크스페이스</option>
          {workspaceOptions.map((w) => (
            <option key={w.key} value={w.key}>
              {w.label}
            </option>
          ))}
        </select>
        <button type="button" className={`button ${sel.active ? "primary" : ""}`} onClick={selection.toggleMode}>
          선택
        </button>
        <select value={filters.provider ?? ""} onChange={(e) => set({ provider: e.target.value || null })}>
          <option value="">모든 프로바이더</option>
          {providers.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </div>

      {sel.active ? <BulkBar boards={boards} /> : null}
      {!connected ? <p className="muted">서버에 연결하는 중…</p> : null}

      {view === "groups" ? (
        <GroupsView showHidden={showHidden.on} nodes={nodes} boards={boards} byKey={byKey} wsById={wsById} hostById={hostById} cardProps={cardProps} />
      ) : (
        <WorkspacesView nodes={nodes} boards={boards} workspaces={workspaces} hosts={hosts} hostFilter={filters.host} cardProps={cardProps} />
      )}

      <section className="archived-section">
        <button className="link" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? "▾" : "▸"} 보관된 에이전트
        </button>
        {showArchived ? <Archived hosts={hosts} filterHost={filters.host} search={search} now={now} /> : null}
      </section>
    </div>
  );
}

type CardProps = { now: number; boards: Boards; showHost: boolean };

// ---- 내 그룹 ----------------------------------------------------------------

function GroupsView({
  showHidden,
  nodes,
  boards,
  byKey,
  wsById,
  hostById,
  cardProps,
}: {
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
  // Inside a box: cards the user placed keep their order; others (new ones) go on top, newest first.
  for (const [groupId, list] of buckets) {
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
      {boards.groups.filter((g) => showHidden || !g.hidden).map((group, index) => (
        <GroupBoard
          key={group.id}
          group={group}
          index={index}
          groups={boards.groups}
          count={(buckets.get(group.id) ?? []).length}
          orderSet={Boolean(boards.order?.[group.id]?.length)}
        >
          {renderCards(buckets.get(group.id) ?? [], group.id)}
        </GroupBoard>
      ))}

      <DropZone groupId={null} className="board unmapped" boxId="g:unmapped">
        <div className="board-head">
          <strong>미분류</strong>
          <span className="muted">{unmapped.length}</span>
          <span className="spacer" />
          {boards.order?.unmapped?.length ? <ResetOrder box="unmapped" /> : null}
        </div>
        <BoxCards boxId="g:unmapped">{renderCards(unmapped, null)}</BoxCards>
      </DropZone>
    </BoxGrid>
  );
}

function DropZone({
  groupId,
  className,
  children,
  boxId,
}: {
  groupId: string | null;
  className: string;
  children: React.ReactNode;
  boxId: string;
}) {
  const [over, setOver] = useState(false);
  const [size] = useBoxSize(boxId);
  const box = useRef<HTMLElement>(null);
  return (
    <section
      ref={box}
      className={`${className} ${over ? "drop-over" : ""} resizable`}
      style={size.w > 1 ? { gridColumn: `span ${size.w}` } : undefined}
      data-box={boxId}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const target = readDrop(e);
        if (!target) return;
        // Anywhere in the box counts: above the first card (header, top gap) puts it first,
        // below the last one puts it last, otherwise between the cards around the pointer.
        const moved = `${target.hostId}:${target.id}`;
        const cardEls = [...e.currentTarget.querySelectorAll<HTMLElement>(".agent-card[data-agent]")];
        const listRect = e.currentTarget.querySelector<HTMLElement>(".card-list")?.getBoundingClientRect() ?? null;
        const { keys, at } = dropIndex(
          cardEls.map((c) => {
            const r = c.getBoundingClientRect();
            return { key: c.dataset.agent!, top: r.top, bottom: r.bottom };
          }),
          moved,
          e.clientY,
          listRect,
        );
        const cards = cardEls;
        void (async () => {
          const inside = cards.some((c) => c.dataset.agent === moved);
          if (!inside) await api.assign({ kind: "agent", ...target }, groupId);
          keys.splice(at, 0, moved);
          await api.setItemOrder(groupId ?? "unmapped", keys);
        })();
      }}
    >
      {children}
      <ResizeHandles id={boxId} box={box} />
    </section>
  );
}

const GROUP_DRAG = "application/x-hub-group";

function GroupBoard({
  group,
  index,
  groups,
  count,
  orderSet,
  children,
}: {
  orderSet?: boolean;
  group: BoardGroup;
  index: number;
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
        {orderSet ? <ResetOrder box={group.id} /> : null}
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

function NewGroupCard() {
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

// ---- 워크스페이스 -----------------------------------------------------------

interface WorkspaceBox {
  key: string;
  hostId: string;
  ws: Workspace | null;
  title: string;
  directory: string;
  nodes: AgentNode[];
  depth: number;
}

function WorkspacesView({
  nodes,
  boards,
  workspaces,
  hosts,
  hostFilter,
  cardProps,
}: {
  nodes: AgentNode[];
  boards: Boards;
  workspaces: Workspace[];
  hosts: Host[];
  hostFilter: string | null;
  cardProps: CardProps;
}) {
  const [showEmpty, setShowEmpty] = useStored("show-empty-ws", { on: false });
  const sections = useMemo(() => {
    const out: Array<{ host: Host; projects: Array<{ key: string; name: string; boxes: WorkspaceBox[] }> }> = [];
    for (const host of hosts) {
      if (hostFilter && host.id !== hostFilter) continue;
      const hostWs = workspaces.filter((w) => w.hostId === host.id);
      const boxes = new Map<string, WorkspaceBox>();
      for (const ws of hostWs) {
        boxes.set(ws.id, { key: `${host.id}:${ws.id}`, hostId: host.id, ws, title: workspaceLabel(ws, ws.directory), directory: ws.directory, nodes: [], depth: 0 });
      }
      for (const node of nodes) {
        if (node.agent.hostId !== host.id) continue;
        let box = node.agent.workspaceId ? boxes.get(node.agent.workspaceId) : undefined;
        if (!box) {
          const id = `cwd:${node.agent.cwd}`;
          box = boxes.get(id) ?? { key: `${host.id}:${id}`, hostId: host.id, ws: null, title: workspaceLabel(undefined, node.agent.cwd), directory: node.agent.cwd, nodes: [], depth: 0 };
          boxes.set(id, box);
        }
        box.nodes.push(node);
      }
      // Projects, with worktrees placed right after the workspace they branch from.
      const projects = new Map<string, { key: string; name: string; boxes: WorkspaceBox[] }>();
      const visible = [...boxes.values()].filter((b) => b.nodes.length > 0 || (showEmpty.on && b.ws));
      const ordered: WorkspaceBox[] = [];
      const children = new Map<string, WorkspaceBox[]>();
      for (const box of visible) {
        const parent = box.ws?.parentWorkspaceId;
        if (parent && visible.some((b) => b.ws?.id === parent)) children.set(parent, [...(children.get(parent) ?? []), box]);
        else ordered.push(box);
      }
      const latest = (b: WorkspaceBox) => b.nodes.reduce((m, n) => (lastActivity(n.agent) > m ? lastActivity(n.agent) : m), "");
      ordered.sort((a, b) => latest(b).localeCompare(latest(a)));
      for (const box of ordered) {
        const projectKey = box.ws?.projectId ?? box.ws?.project ?? `dir:${box.directory}`;
        const projectName = box.ws?.project || box.title;
        const project = projects.get(projectKey) ?? { key: `${host.id}:${projectKey}`, name: projectName, boxes: [] };
        project.boxes.push(box);
        for (const child of children.get(box.ws?.id ?? "") ?? []) project.boxes.push({ ...child, depth: 1 });
        projects.set(projectKey, project);
      }
      if (projects.size) out.push({ host, projects: [...projects.values()] });
    }
    return out;
  }, [nodes, workspaces, hosts, hostFilter, showEmpty.on]);

  return (
    <>
      <label className="check right">
        <input type="checkbox" checked={showEmpty.on} onChange={(e) => setShowEmpty({ on: e.target.checked })} />
        에이전트 없는 워크스페이스도 보기
      </label>
      {sections.length === 0 ? <p className="muted center">없음</p> : null}
      {sections.map(({ host, projects }) => (
        <div key={host.id} className="host-section">
          {hosts.length > 1 ? (
            <h2 className="host-title">
              <i className={`dot host-${host.status}`} /> {host.label}
            </h2>
          ) : null}
          {/* Every workspace of the host side by side, newest first; the project is a small label on each box. */}
          <BoxGrid className="board-flow ws-flow">
            {projects
              .flatMap((project) => project.boxes.map((box) => ({ box, project: project.name })))
              .map(({ box, project }) => (
                <WorkspaceCard key={box.key} box={box} project={project} boards={boards} cardProps={cardProps} />
              ))}
          </BoxGrid>
        </div>
      ))}
    </>
  );
}

function WorkspaceCard({ box, project, boards, cardProps }: { box: WorkspaceBox; project: string; boards: Boards; cardProps: CardProps }) {
  const running = box.nodes.filter((n) => bucketOf(n.agent) === "running").length;
  const attention = box.nodes.filter((n) => bucketOf(n.agent) === "attention").length;
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, , , sized] = useBoxSize(`w:${box.key}`);
  return (
    <div
      ref={boxRef}
      className={`board ws-card resizable ${box.depth ? "worktree" : ""}`}
      style={size.w > 1 ? { gridColumn: `span ${size.w}` } : undefined}
      data-box={`w:${box.key}`}
    >
      <ResizeHandles id={`w:${box.key}`} box={boxRef} />
      <div className="ws-card-head">
        <div className="ws-card-title">
          {box.ws ? <WorkspaceTitle hostId={box.hostId} workspaceId={box.ws.id} title={box.title} /> : <strong>{box.title}</strong>}
          {box.ws?.kind === "worktree" ? <span className="tag">worktree{box.ws.branch ? ` · ${box.ws.branch}` : ""}</span> : null}
          {!box.ws ? <span className="tag">워크스페이스 없음</span> : null}
        </div>
        <div className="muted small ws-dir" title={box.directory}>
          {project && project !== box.title ? <span className="ws-project">{project}</span> : null}
          {box.directory}
        </div>
        <div className="ws-card-stats">
          <span className="muted small">에이전트 {box.nodes.length}</span>
          {running ? <span className="pill running small">실행 중 {running}</span> : null}
          {attention ? <span className="pill attention small">확인 필요 {attention}</span> : null}
          <span className="spacer" />
          {box.ws ? <WorkspaceGroupPicker boards={boards} hostId={box.hostId} workspaceId={box.ws.id} /> : null}
        </div>
      </div>
      {box.nodes.length || sized ? (
        <CardList visible={size.h} fill={sized}>
          {[...box.nodes]
            .sort((x, y) => lastActivity(y.agent).localeCompare(lastActivity(x.agent)))
            .map((node) => (
              <AgentCard key={agentKey(node.agent)} agent={node.agent} children={node.children} {...cardProps} showHost={false} />
            ))}
        </CardList>
      ) : (
        <p className="muted small">에이전트 없음</p>
      )}
    </div>
  );
}

// ---- 보관 -------------------------------------------------------------------

function Archived({ hosts, filterHost, search, now }: { hosts: Host[]; filterHost: string | null; search: string; now: number }) {
  const [state, setState] = useState<{ loading: boolean; agents: Agent[]; errors: string[] } | null>(null);
  const targets = hosts.filter((h) => h.status === "online" && (!filterHost || h.id === filterHost));
  const key = targets.map((h) => h.id).join(",");
  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, agents: [], errors: [] });
    void Promise.allSettled(targets.map((h) => api.archived(h.id))).then((results) => {
      if (cancelled) return;
      const agentsOut: Agent[] = [];
      const errors: string[] = [];
      results.forEach((r, i) => (r.status === "fulfilled" ? agentsOut.push(...r.value) : errors.push(`${targets[i].label}: ${r.reason}`)));
      agentsOut.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
      setState({ loading: false, agents: agentsOut, errors });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const hostById = new Map(hosts.map((h) => [h.id, h]));
  const list = (state?.agents ?? []).filter((a) => matches(a, search));
  return (
    <div>
      {state?.loading ? <p className="muted">불러오는 중…</p> : null}
      {state?.errors.map((e) => (
        <p key={e} className="error">
          {e}
        </p>
      ))}
      {!state?.loading && list.length === 0 ? <p className="muted">없음</p> : null}
      <div className="card-grid">
        {list.map((agent) => (
          <a key={agentKey(agent)} className="agent-card archived" href={href({ page: "agent", hostId: agent.hostId, agentId: agent.id })}>
            <div className="agent-card-top">
              <span className="pill idle">보관됨</span>
              <span className="spacer" />
              <span className="muted small">{formatAgo(agent.archivedAt, now)}</span>
            </div>
            <div className="agent-card-title">{agent.title || "(제목 없음)"}</div>
            <div className="agent-card-meta muted small">
              <ProviderLogo provider={agent.provider} size={13} /> {agent.cwd}
              {hosts.length > 1 ? ` · ${hostById.get(agent.hostId)?.label ?? ""}` : ""}
            </div>
            <div className="agent-card-foot">
              <span className="spacer" />
              <button
                type="button"
                className="button small primary"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void api.unarchive(agent.hostId, agent.id).then(() => {
                    setState((s) => (s ? { ...s, agents: s.agents.filter((x) => !(x.id === agent.id && x.hostId === agent.hostId)) } : s));
                    openAgent({ hostId: agent.hostId, agentId: agent.id });
                  });
                }}
              >
                다시 시작
              </button>
            </div>
          </a>
        ))}
      </div>
    </div>
  );
}

function BulkBar({ boards }: { boards: Boards }) {
  const sel = useSelection();
  const { agents } = useLive();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = [...sel.keys].map((k) => {
    const i = k.indexOf(":");
    return { hostId: k.slice(0, i), id: k.slice(i + 1) };
  });
  const run = async (fn: (t: { hostId: string; id: string }) => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    const failed = (await Promise.allSettled(targets.map(fn))).filter((r) => r.status === "rejected").length;
    setBusy(false);
    setConfirm(false);
    if (failed) setError(`${failed}개 실패`);
    else selection.clear();
  };
  const n = targets.length;
  // Only simple tool requests; plans and questions need the full prompt.
  const pending = agents
    .filter((a) => sel.keys.has(`${a.hostId}:${a.id}`))
    .flatMap((a) => a.pendingPermissions.filter((p) => p.kind === "tool" && !p.actions?.length).map((p) => ({ a, p })));
  const seenable = agents
    .filter((a) => sel.keys.has(`${a.hostId}:${a.id}`) && a.requiresAttention && !a.pendingPermissions.length && a.attentionReason !== "permission")
    .map((a) => ({ hostId: a.hostId, agentId: a.id }));
  const answerAll = async (behavior: "allow" | "deny") => {
    setBusy(true);
    setError(null);
    const failed = (await Promise.allSettled(pending.map(({ a, p }) => api.permission(a.hostId, a.id, { requestId: p.id, behavior })))).filter(
      (r) => r.status === "rejected",
    ).length;
    setBusy(false);
    if (failed) setError(`${failed}개 실패`);
  };
  return (
    <div className="bulk-bar">
      <strong>{n}개</strong>
      <select
        value=""
        disabled={!n || busy}
        onChange={(e) => {
          const v = e.target.value;
          if (v) void run((t) => api.assign({ kind: "agent", ...t }, v === "-" ? null : v));
        }}
      >
        <option value="">그룹으로…</option>
        {boards.groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
        <option value="-">미분류</option>
      </select>
      {confirm ? (
        <>
          <button type="button" className="button danger" disabled={busy} onClick={() => void run((t) => api.archive(t.hostId, t.id))}>
            {n}개 보관
          </button>
          <button type="button" className="button" onClick={() => setConfirm(false)}>
            취소
          </button>
        </>
      ) : (
        <button type="button" className="button" disabled={!n || busy} onClick={() => setConfirm(true)}>
          보관
        </button>
      )}
      {seenable.length ? (
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            api
              .seenMany(seenable)
              .then(selection.clear)
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          확인함 {seenable.length}
        </button>
      ) : null}
      {pending.length ? (
        <>
          <button type="button" className="button primary" disabled={busy} onClick={() => void answerAll("allow")}>
            권한 {pending.length}개 허용
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => void answerAll("deny")}>
            거절
          </button>
        </>
      ) : null}
      {error ? <span className="error small">{error}</span> : null}
      <span className="spacer" />
      <button type="button" className="button" onClick={selection.clear}>
        닫기
      </button>
    </div>
  );
}

function WorkspaceTitle({ hostId, workspaceId, title }: { hostId: string; workspaceId: string; title: string }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string | null>(null);
  if (!editing)
    return (
      <>
        <strong className="ws-title" title="더블클릭해서 이름 바꾸기" onDoubleClick={() => (setValue(title), setEditing(true))}>
          {title}
        </strong>
        <button type="button" className="icon ws-rename" title="워크스페이스 이름 바꾸기" aria-label="워크스페이스 이름 바꾸기" onClick={(e) => (e.stopPropagation(), setValue(title), setEditing(true))}>
          ✎
        </button>
      </>
    );
  const save = () => {
    setEditing(false);
    if (value.trim() === title) return;
    api.setWorkspaceTitle(hostId, workspaceId, value).catch((e) => setError((e as Error).message));
  };
  return (
    <>
      <input
        className="ws-title-input"
        autoFocus
        value={value}
        maxLength={200}
        onChange={(e) => setValue(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") save();
          if (e.key === "Escape") (e.stopPropagation(), setEditing(false));
        }}
      />
      {error ? <span className="error small">{error}</span> : null}
    </>
  );
}

/** A box's cards in one column, tall enough for `visible` cards; the rest scroll inside. */
function CardList({ children, visible: override, fill }: { children: React.ReactNode[]; visible?: number; fill?: boolean }) {
  const [{ cardsVisible }] = usePrefs();
  const visible = override ?? cardsVisible;
  const ref = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState<number | null>(null);
  const [step, setStep] = useState(150);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const cards = [...el.querySelectorAll<HTMLElement>(".agent-card")];
      // Same card height the resize handles use, also for an empty box.
      const sample = cards[0] ?? document.querySelector<HTMLElement>(".board .agent-card");
      if (sample) setStep(sample.getBoundingClientRect().height + 8);
      if (cards.length <= visible) return setMax(null);
      // Up to the top of the first hidden card's bundle (or the card itself), so `visible` cards show.
      const top = (e: HTMLElement) => e.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      setMax(top(cards[visible]) - 4);
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const item of [...el.querySelectorAll(".agent-card")].slice(0, visible + 1)) ro.observe(item);
    return () => ro.disconnect();
  }, [children.length, visible]);
  return (
    <div
      className="card-grid card-list"
      ref={ref}
      // A box the user sized keeps that height even with fewer cards (or none) in it.
      style={{ ...(max ? { maxHeight: max } : {}), ...(fill ? { minHeight: visible * step - 8 } : {}) }}
    >
      {children}
    </div>
  );
}

function ResetOrder({ box }: { box: string }) {
  return (
    <button type="button" className="button small order-reset" title="직접 정한 순서를 지우고 최근순으로" onClick={() => void api.setItemOrder(box, [])}>
      최근순
    </button>
  );
}

/**
 * Drop target around one card: dropping another card above or below it places it there,
 * moving it into this box first when it came from another group.
 */
function CardSlot({
  cardKey,
  groupId,
  keys,
  byKey,
  boards,
  children,
}: {
  cardKey: string;
  groupId: string | null;
  keys: string[];
  byKey: Map<string, Agent>;
  boards: Boards;
  children: React.ReactNode;
}) {
  const [side, setSide] = useState<"before" | "after" | null>(null);
  return (
    <div
      className={`card-slot ${side ? `drop-${side}` : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        setSide(e.clientY < r.top + r.height / 2 ? "before" : "after");
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setSide(null);
      }}
      onDrop={(e) => {
        const where = side;
        setSide(null);
        const dropped = readDrop(e);
        if (!dropped) return;
        e.preventDefault();
        e.stopPropagation();
        const moved = `${dropped.hostId}:${dropped.id}`;
        if (moved === cardKey) return;
        const rest = keys.filter((k) => k !== moved);
        const at = rest.indexOf(cardKey) + (where === "after" ? 1 : 0);
        rest.splice(Math.max(0, at), 0, moved);
        void (async () => {
          const agent = byKey.get(moved);
          const current = agent ? (placementOf(agent, boards, byKey)?.groupId ?? null) : null;
          if (current !== groupId) await api.assign({ kind: "agent", hostId: dropped.hostId, id: dropped.id }, groupId);
          await api.setItemOrder(groupId ?? "unmapped", rest);
        })();
      }}
    >
      {children}
    </div>
  );
}

/** A box's card list, as tall as the box's chosen number of cards. */
function BoxCards({ boxId, children }: { boxId: string; children: React.ReactNode[] }) {
  const [size, , , sized] = useBoxSize(boxId);
  if (!children.length && !sized) return null;
  return (
    <CardList visible={size.h} fill={sized}>
      {children}
    </CardList>
  );
}
