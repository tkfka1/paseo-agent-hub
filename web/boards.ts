import type { Agent, BoardGroup, Boards, Workspace } from "./types";
import { agentKey } from "./types";

export type Placement = { groupId: string; via: "agent" | "workspace" | "parent" } | null;

export const agentMapKey = (hostId: string, agentId: string) => `${hostId}:a:${agentId}`;
export const workspaceMapKey = (hostId: string, workspaceId: string) => `${hostId}:w:${workspaceId}`;

/** Where an agent shows up on "내 그룹": its own mapping, then its workspace's, then its parent's. */
export function placementOf(agent: Agent, boards: Boards, byKey: Map<string, Agent>, depth = 0): Placement {
  const valid = (id: string | undefined) => (id && boards.groups.some((g) => g.id === id) ? id : undefined);
  const own = valid(boards.assign[agentMapKey(agent.hostId, agent.id)]);
  if (own) return { groupId: own, via: "agent" };
  const ws = agent.workspaceId ? valid(boards.assign[workspaceMapKey(agent.hostId, agent.workspaceId)]) : undefined;
  if (ws) return { groupId: ws, via: "workspace" };
  if (agent.parentAgentId && depth < 5) {
    const parent = byKey.get(`${agent.hostId}:${agent.parentAgentId}`);
    if (parent) {
      const p = placementOf(parent, boards, byKey, depth + 1);
      if (p) return { groupId: p.groupId, via: "parent" };
    }
  }
  return null;
}

export interface AgentNode {
  agent: Agent;
  children: Agent[];
}

/** Nests sub-agents under their parent when the parent is in the list. */
export function nest(agents: Agent[]): AgentNode[] {
  const byKey = new Map(agents.map((a) => [agentKey(a), a]));
  const children = new Map<string, Agent[]>();
  const roots: Agent[] = [];
  for (const agent of agents) {
    const parentKey = agent.parentAgentId ? `${agent.hostId}:${agent.parentAgentId}` : null;
    if (parentKey && byKey.has(parentKey)) {
      const list = children.get(parentKey) ?? [];
      list.push(agent);
      children.set(parentKey, list);
    } else roots.push(agent);
  }
  return roots.map((agent) => ({ agent, children: children.get(agentKey(agent)) ?? [] }));
}

export function workspaceLabel(ws: Workspace | undefined, cwd: string): string {
  if (!ws) return cwd.split("/").filter(Boolean).pop() ?? cwd;
  return ws.title || ws.name || ws.directory.split("/").filter(Boolean).pop() || ws.directory;
}

export function groupName(groups: BoardGroup[], id: string | undefined): string | null {
  return groups.find((g) => g.id === id)?.name ?? null;
}
