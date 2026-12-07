import { type AgentNode } from "../../boards";
import { BUCKETS, bucketOf, lastActivity, type Agent, type Bucket } from "../../types";

export function matches(agent: Agent, search: string, notes: Record<string, string>): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  return [agent.title, agent.provider, agent.model, agent.cwd, agent.id, notes[`${agent.hostId}:${agent.id}`]].some((v) =>
    v?.toLowerCase().includes(needle),
  );
}

export function byPriority(a: AgentNode, b: AgentNode): number {
  return (
    BUCKETS.indexOf(bucketOf(a.agent)) - BUCKETS.indexOf(bucketOf(b.agent)) ||
    lastActivity(b.agent).localeCompare(lastActivity(a.agent))
  );
}

/** A card passes the filters if the agent itself or one of its sub-agents does. */
export function nodeMatches(node: AgentNode, status: Bucket | "all", search: string, notes: Record<string, string>): boolean {
  const all = [node.agent, ...node.children];
  return (status === "all" || all.some((a) => bucketOf(a) === status)) && all.some((a) => matches(a, search, notes));
}
