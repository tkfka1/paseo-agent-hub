import { useLive } from "../live";
import { closePaneHref, type AgentRef, type PaneTool } from "../router";

const navigate = (hash: string) => (location.hash = hash.replace(/^#?/, "#"));
import { FilesPanel } from "./FilesPanel";

import { lazyNamed } from "../lazy";

/** xterm.js is large; it loads the first time a terminal opens. */
const TerminalPanel = lazyNamed<{ hostId: string; workspaceId: string }>(() => import("./TerminalPanel"), "TerminalPanel");
import { useCloseTerminal } from "../terminals";
import { PaneIcon } from "./PaneIcon";
import { BrowserPanel } from "./BrowserPanel";

/** An agent's files, terminal or hub browser as a pane of its own, next to the chat. The header is the drag handle. */
export function ToolPane({ ref_, tool }: { ref_: AgentRef; tool: PaneTool }) {
  const { agents, workspaces } = useLive();
  const agent = agents.find((a) => a.hostId === ref_.hostId && a.id === ref_.agentId);
  const ws = agent?.workspaceId ? workspaces.find((w) => w.hostId === ref_.hostId && w.id === agent.workspaceId) : null;
  const term = useCloseTerminal(ref_.hostId, agent?.workspaceId, () => navigate(closePaneHref(ref_)));
  const where = ws?.title || ws?.name || agent?.cwd?.split(/[\\/]/).filter(Boolean).pop() || "";
  return (
    <div className="agent-page pane tool-pane">
      <header className="agent-head tool-head">
        <span className="tool-icon" aria-hidden="true">
          <PaneIcon name={tool === "files" ? "folder" : tool === "browser" ? "globe" : "terminal"} />
        </span>
        <div className="tool-title">
          <strong>{tool === "files" ? "파일" : tool === "browser" ? "브라우저" : "터미널"}</strong>
          <span className="muted small">
            {where}
            {agent?.title ? ` · ${agent.title}` : ""}
          </span>
        </div>
        <a
          className="pane-icon"
          href={closePaneHref(ref_)}
          title="닫기"
          aria-label="닫기"
          onClick={(e) => {
            if (tool !== "term") return;
            e.preventDefault();
            void term.ask();
          }}
        >
          <PaneIcon name="close" />
        </a>
        {term.dialog}
      </header>
      <div className="tool-body">
        {!agent ? <p className="muted center">불러오는 중…</p> : null}
        {agent && tool === "files" ? <FilesPanel hostId={ref_.hostId} agentId={ref_.agentId} /> : null}
        {agent && tool === "browser" ? <BrowserPanel hostId={ref_.hostId} agentId={ref_.agentId} workspaceId={agent.workspaceId ?? null} bare /> : null}
        {agent && tool === "term" ? (
          agent.workspaceId ? <TerminalPanel hostId={ref_.hostId} workspaceId={agent.workspaceId} /> : <p className="muted center">이 에이전트는 워크스페이스가 없어 터미널을 열 수 없습니다.</p>
        ) : null}
      </div>
    </div>
  );
}
