import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { selection, useSelection } from "../selection";
import { groupName, nest, placementOf, workspaceLabel, type AgentNode } from "../boards";
import { ProviderLogo } from "../components/ProviderLogo";
import { AgentCard, DRAG_TYPE, WorkspaceGroupPicker } from "../components/AgentCard";
import { useNow, useStored } from "../hooks";
import { useLive } from "../live";
import { href, type View } from "../router";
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
}

const DEFAULT_FILTERS: Filters = { status: "all", host: null, provider: null };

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
  const set = (patch: Partial<Filters>) => setFilters({ ...filters, ...patch });

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const wsById = useMemo(() => new Map(workspaces.map((w) => [`${w.hostId}:${w.id}`, w])), [workspaces]);
  const byKey = useMemo(() => new Map(agents.map((a) => [agentKey(a), a])), [agents]);
  const multiHost = hosts.length > 1;

  const scoped = agents.filter((a) => (!filters.host || a.hostId === filters.host) && (!filters.provider || a.provider === filters.provider));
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
          <h1>{view === "groups" ? "내 그룹" : "워크스페이스"}</h1>
          <p className="muted">
            호스트 {hosts.length}개 · 에이전트 {scoped.length}개
          </p>
        </div>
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
          <select value={filters.host ?? ""} onChange={(e) => set({ host: e.target.value || null, provider: null })}>
            <option value="">모든 호스트</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        ) : null}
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
        <GroupsView nodes={nodes} boards={boards} byKey={byKey} wsById={wsById} hostById={hostById} cardProps={cardProps} />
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
  nodes,
  boards,
  byKey,
  wsById,
  hostById,
  cardProps,
}: {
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
  // Inside a group box the most recently active agent comes first.
  for (const list of buckets.values()) list.sort((a, b) => lastActivity(b.node.agent).localeCompare(lastActivity(a.node.agent)));
  const unmapped = buckets.get(null) ?? [];

  const renderCards = (items: Array<{ node: AgentNode; inherited: string | null }>, showContext = true) =>
    items.map(({ node, inherited }) => {
      const ws = node.agent.workspaceId ? wsById.get(`${node.agent.hostId}:${node.agent.workspaceId}`) : undefined;
      return (
        <AgentCard
          key={agentKey(node.agent)}
          agent={node.agent}
          children={node.children}
          host={hostById.get(node.agent.hostId)}
          context={showContext ? workspaceLabel(ws, node.agent.cwd) : null}
          inheritedGroup={inherited}
          {...cardProps}
        />
      );
    });

  /** Cards of one box, bundled by workspace (newest workspace first), each bundle in its own small box. */
  const renderByWorkspace = (items: Array<{ node: AgentNode; inherited: string | null }>) => {
    const bundles = new Map<string, { key: string; hostId: string; ws: Workspace | undefined; label: string; items: typeof items }>();
    for (const item of items) {
      const a = item.node.agent;
      const ws = a.workspaceId ? wsById.get(`${a.hostId}:${a.workspaceId}`) : undefined;
      const key = ws ? `${a.hostId}:${ws.id}` : `${a.hostId}:cwd:${a.cwd}`;
      const b = bundles.get(key) ?? { key, hostId: a.hostId, ws, label: workspaceLabel(ws, a.cwd), items: [] };
      b.items.push(item);
      bundles.set(key, b);
    }
    // Items are already newest first, so the first bundle seen is the most recent one.
    return [...bundles.values()].map((b) => (
      <div key={b.key} className="ws-bundle">
        <div className="ws-bundle-head">
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
          </svg>
          {b.ws ? <WorkspaceTitle hostId={b.hostId} workspaceId={b.ws.id} title={b.label} /> : <strong className="ws-title static">{b.label}</strong>}
          <span className="muted">{b.items.length}</span>
        </div>
        {renderCards(b.items, false)}
      </div>
    ));
  };

  // One card per row in every box; the box shows three cards and scrolls for the rest.
  const spanFor = (_count: number) => 1;

  return (
    <div className="board-flow">
      {boards.groups.map((group, index) => (
        <GroupBoard
          key={group.id}
          group={group}
          index={index}
          groups={boards.groups}
          count={(buckets.get(group.id) ?? []).length}
          span={spanFor((buckets.get(group.id) ?? []).length)}
        >
          {renderByWorkspace(buckets.get(group.id) ?? [])}
        </GroupBoard>
      ))}

      <DropZone groupId={null} className="board unmapped" span={spanFor(unmapped.length)}>
        <div className="board-head">
          <strong>미분류</strong>
          <span className="muted">{unmapped.length}</span>
          <span className="spacer" />
        </div>
        {unmapped.length ? <CardList>{renderByWorkspace(unmapped)}</CardList> : null}
      </DropZone>

      <NewGroupCard />
    </div>
  );
}

function DropZone({ groupId, className, children, span = 1 }: { groupId: string | null; className: string; children: React.ReactNode; span?: number }) {
  const [over, setOver] = useState(false);
  return (
    <section
      className={`${className} ${over ? "drop-over" : ""}`}
      style={span > 1 ? { gridColumn: `span ${span}` } : undefined}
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
        if (target) void api.assign({ kind: "agent", ...target }, groupId);
      }}
    >
      {children}
    </section>
  );
}

const GROUP_DRAG = "application/x-hub-group";

function GroupBoard({
  group,
  index,
  groups,
  count,
  span,
  children,
}: {
  group: BoardGroup;
  index: number;
  groups: BoardGroup[];
  count: number;
  span: number;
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
    <DropZone groupId={group.id} span={span} className={`board c-${group.color} ${dropSide ? `group-drop-${dropSide}` : ""}`}>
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
      {children.length ? <CardList>{children}</CardList> : null}
    </DropZone>
  );
}

function NewGroupCard() {
  const [name, setName] = useState("");
  const [open, setOpen] = useState(false);
  if (!open)
    return (
      <button type="button" className="new-group-btn" onClick={() => setOpen(true)}>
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
          {projects.map((project) => (
            <section key={project.key} className="project">
              <h3 className="project-title">
                {project.name} <span className="muted small">워크스페이스 {project.boxes.length}</span>
              </h3>
              <div className="ws-grid">
                {project.boxes.map((box) => (
                  <WorkspaceCard key={box.key} box={box} boards={boards} cardProps={cardProps} />
                ))}
              </div>
            </section>
          ))}
        </div>
      ))}
    </>
  );
}

function WorkspaceCard({ box, boards, cardProps }: { box: WorkspaceBox; boards: Boards; cardProps: CardProps }) {
  const running = box.nodes.filter((n) => bucketOf(n.agent) === "running").length;
  const attention = box.nodes.filter((n) => bucketOf(n.agent) === "attention").length;
  return (
    <div className={`ws-card ${box.depth ? "worktree" : ""}`}>
      <div className="ws-card-head">
        <div className="ws-card-title">
          {box.ws ? <WorkspaceTitle hostId={box.hostId} workspaceId={box.ws.id} title={box.title} /> : <strong>{box.title}</strong>}
          {box.ws?.kind === "worktree" ? <span className="tag">worktree{box.ws.branch ? ` · ${box.ws.branch}` : ""}</span> : null}
          {!box.ws ? <span className="tag">워크스페이스 없음</span> : null}
        </div>
        <div className="muted small ws-dir">{box.directory}</div>
        <div className="ws-card-stats">
          <span className="muted small">에이전트 {box.nodes.length}</span>
          {running ? <span className="pill running small">실행 중 {running}</span> : null}
          {attention ? <span className="pill attention small">확인 필요 {attention}</span> : null}
          <span className="spacer" />
          {box.ws ? <WorkspaceGroupPicker boards={boards} hostId={box.hostId} workspaceId={box.ws.id} /> : null}
        </div>
      </div>
      {box.nodes.length ? (
        <div className="ws-card-agents">
          {box.nodes.map((node) => (
            <AgentCard key={agentKey(node.agent)} agent={node.agent} children={node.children} compact {...cardProps} showHost={false} />
          ))}
        </div>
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
function CardList({ children, visible = 3 }: { children: React.ReactNode[]; visible?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const cards = [...el.querySelectorAll<HTMLElement>(".agent-card")];
      if (cards.length <= visible) return setMax(null);
      // Up to the top of the first hidden card's bundle (or the card itself), so `visible` cards show.
      const top = (e: HTMLElement) => e.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      const next = cards[visible];
      const bundle = next.parentElement?.classList.contains("ws-bundle") && next.parentElement.querySelector(".agent-card") === next ? next.parentElement : next;
      setMax(top(bundle) - 4);
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const item of [...el.querySelectorAll(".agent-card")].slice(0, visible + 1)) ro.observe(item);
    return () => ro.disconnect();
  }, [children.length, visible]);
  return (
    <div className="card-grid card-list" ref={ref} style={max ? { maxHeight: max } : undefined}>
      {children}
    </div>
  );
}
