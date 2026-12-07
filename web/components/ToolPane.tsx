import { useLive } from "../live";
import { closePaneHref, type AgentRef, type PaneTool } from "../router";
import { FilesPanel } from "./FilesPanel";
import { TerminalPanel } from "./TerminalPanel";

/** An agent's files or terminal as a pane of its own, next to the chat. The header is the drag handle. */
export function ToolPane({ ref_, tool }: { ref_: AgentRef; tool: PaneTool }) {
  const { agents, workspaces } = useLive();
  const agent = agents.find((a) => a.hostId === ref_.hostId && a.id === ref_.agentId);
  const ws = agent?.workspaceId ? workspaces.find((w) => w.hostId === ref_.hostId && w.id === agent.workspaceId) : null;
  const where = ws?.title || ws?.name || agent?.cwd?.split(/[\\/]/).filter(Boolean).pop() || "";
  return (
    <div className="agent-page pane tool-pane">
      <header className="agent-head tool-head">
        <span className="tool-icon" aria-hidden="true">
          {tool === "files" ? (
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <path d="m7 9 3 3-3 3M13 15h4" />
            </svg>
          )}
        </span>
        <div className="tool-title">
          <strong>{tool === "files" ? "파일" : "터미널"}</strong>
          <span className="muted small">
            {where}
            {agent?.title ? ` · ${agent.title}` : ""}
          </span>
        </div>
        <a className="pane-icon" href={closePaneHref(ref_)} title="닫기" aria-label="닫기">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
            <path d="M18 6 6 18M6 6l12 12" />
          </svg>
        </a>
      </header>
      <div className="tool-body">
        {!agent ? <p className="muted center">불러오는 중…</p> : null}
        {agent && tool === "files" ? <FilesPanel hostId={ref_.hostId} agentId={ref_.agentId} /> : null}
        {agent && tool === "term" ? (
          agent.workspaceId ? <TerminalPanel hostId={ref_.hostId} workspaceId={agent.workspaceId} /> : <p className="muted center">이 에이전트는 워크스페이스가 없어 터미널을 열 수 없습니다.</p>
        ) : null}
      </div>
    </div>
  );
}
