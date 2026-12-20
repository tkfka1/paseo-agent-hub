import { useMemo, useRef, useState } from "react";
import { FoldButton, useBoxFold } from "./groups";
import { compareAgents } from "../../order";
import { usePrefs } from "../../hooks";
import { api } from "../../api";
import { workspaceLabel, type AgentNode } from "../../boards";
import { AgentCard, WorkspaceGroupPicker } from "../../components/AgentCard";
import { useStored } from "../../hooks";
import { BoxGrid, ResizeHandles, useBoxSize } from "../../boxes";
import { agentKey, bucketOf, lastActivity, type Boards, type Host, type Workspace } from "../../types";
import { CardProps, CardList } from "./shared";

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

export function WorkspacesView({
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
  // 정렬 (workspaces have no dragged order: 직접 정한 순서 is the most recent first).
  const [{ cardSort }] = usePrefs();
  const cmp = compareAgents(!cardSort || cardSort === "manual" ? "recent" : cardSort);
  const running = box.nodes.filter((n) => bucketOf(n.agent) === "running").length;
  const attention = box.nodes.filter((n) => bucketOf(n.agent) === "attention").length;
  const boxRef = useRef<HTMLDivElement>(null);
  const [size, , , sized] = useBoxSize(`w:${box.key}`);
  const [folded, toggleFold] = useBoxFold(`w:${box.key}`);
  const sorted = [...box.nodes].sort((x, y) => cmp(x.agent, y.agent));
  return (
    <div
      ref={boxRef}
      className={`board ws-card resizable ${box.depth ? "worktree" : ""} ${folded ? "is-folded" : ""}`}
      style={size.w > 1 ? { gridColumn: `span ${size.w}` } : undefined}
      data-box={`w:${box.key}`}
    >
      <ResizeHandles id={`w:${box.key}`} box={boxRef} />
      <div className="ws-card-head">
        <div className="ws-card-title">
          <FoldButton folded={folded} onToggle={toggleFold} name={box.title} />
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
      {folded ? null : box.nodes.length || sized ? (
        <CardList visible={size.h} fill={sized} memoryKey={`w:${box.key}`}>
          {sorted.map((node) => (
            <AgentCard key={agentKey(node.agent)} agent={node.agent} children={node.children} {...cardProps} showHost={false} />
          ))}
        </CardList>
      ) : (
        <p className="muted small">에이전트 없음</p>
      )}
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
