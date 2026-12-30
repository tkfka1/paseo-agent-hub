// Plain shapes the hub hands to browsers, and the conversions from Paseo's payloads.

import type { AuthFailure } from "./probe.js";

type Any = Record<string, any>;

export type HostStatus = "connecting" | "online" | "offline" | "error" | "disabled";

export interface HostView {
  id: string;
  label: string;
  target: string;
  enabled: boolean;
  status: HostStatus;
  error: string | null;
  /** Set when the daemon rejected our password; we stop retrying until it changes. */
  authFailure: AuthFailure | null;
  serverId: string | null;
  hostname: string | null;
  version: string | null;
  agentCount: number;
  health: HostHealth;
  /**
   * Providers whose agents can take a message into a running turn (지금 끼어들기). Others (ACP ones such
   * as Kiro) replace the turn instead, so the hub offers them 끝나면 보내기 / 멈추고 보내기 only. null: unknown.
   */
  steerProviders?: string[] | null;
}

/** How the hub's link to a host has been (since the hub started). */
export interface HostHealth {
  /** Round trip of the last ping, and the median of the last few, in ms. */
  latencyMs: number | null;
  latencyMedianMs: number | null;
  latencyAt: string | null;
  /** When it came online this time. */
  onlineSince: string | null;
  /** The last time an online host dropped, and why. */
  lastDropAt: string | null;
  lastDropReason: string | null;
  /** How many times it dropped and came back. */
  drops: number;
}

/**
 * "Individual quota reached … Resets in 149h25m50s", "You've hit your usage limit", "rate limit
 * exceeded", "5-hour limit reached – resets 3pm": a reply that only says the limit ran out.
 * Returns when it resets, if it says (relative to `at`).
 */
export function quotaOf(text: string, at: string | null): { message: string; resetsAt: string | null } | null {
  const t = text.trim();
  // Only a short notice that starts with it (after "⚠" or "[System Error]"); previews are cut at
  // 280 characters, so anything that long is a real answer that happens to mention limits.
  if (t.length > 260) return null;
  const head = t.replace(/^(?:[⚠️!\s]+|\[[^\]]{1,30}\]\s*)+/, "").slice(0, 90);
  if (!/^(?:error:?\s*)?(?:you'?ve |you have )?(individual |daily |monthly |weekly )?(quota (reached|exceeded)|usage limit|rate[ -]?limit(ed)?\b|(\S+ )?limit reached|hit (?:your|the) [\w -]*limit|out of credits|credits? (exhausted|depleted)|사용 ?한도[를에가]? ?(모두 )?(초과|소진|도달))/i.test(head)) return null;
  let resetsAt: string | null = null;
  // "resets 8:50pm (Asia/Seoul)", "resets at 5am": the next such time in that zone (Seoul if none).
  const abs = t.match(/resets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([\w/+-]+)\))?/i);
  if (abs && (abs[2] || abs[3])) {
    let hour = Number(abs[1]) % 12;
    if (abs[3]?.toLowerCase() === "pm") hour += 12;
    if (!abs[3]) hour = Number(abs[1]);
    resetsAt = nextLocalTime(hour, Number(abs[2] ?? 0), abs[4] ?? "Asia/Seoul", at ? Date.parse(at) : Date.now());
  }
  const rel = t.match(/resets? in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
  if (!resetsAt && rel && (rel[1] || rel[2] || rel[3])) {
    const ms = ((Number(rel[1] ?? 0) * 24 + Number(rel[2] ?? 0)) * 60 + Number(rel[3] ?? 0)) * 60_000;
    resetsAt = new Date((at ? Date.parse(at) : Date.now()) + ms).toISOString();
  }
  const line = t.split("\n").map((l) => l.trim()).find(Boolean) ?? t;
  return { message: line.replace(/^[⚠️\s]+/, "").slice(0, 200), resetsAt };
}

/** The next moment it is hour:minute in `timeZone`, after `from`. */
function nextLocalTime(hour: number, minute: number, timeZone: string, from: number): string | null {
  try {
    for (let step = 0; step < 48 * 60; step += 1) {
      const t = from + step * 60_000;
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(t).map((x) => [x.type, x.value]));
      if (Number(p.hour) === hour && Number(p.minute) === minute) return new Date(Math.floor(t / 60_000) * 60_000).toISOString();
    }
  } catch {
    /* unknown zone */
  }
  return null;
}

/** "Failed to authenticate", "login expired", "please log in": the provider wants its login renewed. */
export function needsLogin(text: string | null | undefined): boolean {
  return !!text && /(failed to authenticate|authentication (failed|required)|login (has )?expired|reached its time limit|please (log|sign) ?in|not (logged|signed) in|invalid api key|unauthori[sz]ed)/i.test(text);
}

/** The parts of a Paseo agent snapshot the browser needs. */
export interface AgentView {
  hostId: string;
  id: string;
  title: string | null;
  provider: string;
  model: string | null;
  /** The model the provider's own session reports it is running (can differ from `model`). */
  runtimeModel: string | null;
  status: string;
  cwd: string;
  workspaceId: string | null;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt: string | null;
  requiresAttention: boolean;
  attentionReason: string | null;
  attentionTimestamp: string | null;
  pendingPermissions: unknown[];
  currentModeId: string | null;
  availableModes: unknown[];
  thinkingOptionId: string | null;
  parentAgentId: string | null;
  archivedAt: string | null;
  activeTurn: unknown;
  /** Background work the agent left running after its turn (Paseo's backgroundWork: shells, sub-agents). */
  backgroundRunning: number;
  /** When the running turn started (Paseo's activeTurn), null when not running. */
  turnStartedAt: string | null;
  /** The last finished turn, recorded by the hub when the agent stopped running. */
  lastTurn: { startedAt: string; endedAt: string } | null;
  lastError: string | null;
  toggles: Array<{ key: string; label: string; description: string | null; on: boolean }>;
  /** Messages sent while the agent was busy that Paseo is holding until the turn ends (hub-tracked). */
  queued: Array<{ id: string; text: string; at: string; held?: boolean; hub?: boolean; images?: number; files?: number }>;
  /** What "이 메시지로 되돌리기" can restore for this agent (the provider decides): the conversation, the files, both. */
  rewind: { conversation: boolean; files: boolean; both: boolean };
  /** Last chat message, for list cards. Filled in by the hub after the timeline is read. */
  preview: { role: "user" | "assistant"; text: string; at: string | null } | null;
  /** The last reply says the account's usage limit ran out (a turn that ends at once with "quota reached"). */
  quota: { message: string; resetsAt: string | null } | null;
  /** The provider's login ran out (from the last error). */
  needsLogin: boolean;
}

export interface WorkspaceView {
  hostId: string;
  id: string;
  name: string;
  title: string | null;
  directory: string;
  project: string;
  projectId: string | null;
  parentWorkspaceId: string | null;
  kind: string;
  branch: string | null;
  status: string;
}

export function toAgentView(hostId: string, agent: Any): AgentView {
  return {
    hostId,
    id: agent.id,
    title: agent.title ?? null,
    provider: agent.provider,
    model: agent.model ?? null,
    runtimeModel: agent.runtimeInfo?.model ?? null,
    status: agent.status,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId ?? null,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt,
    lastUserMessageAt: agent.lastUserMessageAt ?? null,
    requiresAttention: !!agent.requiresAttention,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp ?? null,
    pendingPermissions: agent.pendingPermissions ?? [],
    currentModeId: agent.currentModeId ?? null,
    availableModes: agent.availableModes ?? [],
    thinkingOptionId: agent.thinkingOptionId ?? null,
    parentAgentId: agent.labels?.["paseo.parent-agent-id"] ?? null,
    archivedAt: agent.archivedAt ?? null,
    activeTurn: agent.activeTurn ?? null,
    turnStartedAt: agent.status === "running" ? (agent.activeTurn?.startedAt ?? null) : null,
    backgroundRunning: Number(agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0) || 0,
    lastTurn: null,
    lastError: agent.lastError ?? null,
    // Provider switches the agent offers (for example ACP "auto_accept") and their current values.
    toggles: ((agent.controls ?? []) as Any[])
      .filter((c) => c?.type === "toggle" && typeof c.key === "string")
      .map((c) => ({ key: c.key, label: c.label ?? c.key, description: c.description ?? null, on: agent.options?.[c.key] === true })),
    preview: null,
    quota: null,
    needsLogin: false,
    queued: [],
    rewind: { conversation: agent.capabilities?.supportsRewindConversation === true, files: agent.capabilities?.supportsRewindFiles === true, both: agent.capabilities?.supportsRewindBoth === true },
  };
}

export function toWorkspaceView(hostId: string, ws: Any): WorkspaceView {
  return {
    hostId,
    id: ws.id,
    name: ws.name,
    title: ws.title ?? null,
    directory: ws.workspaceDirectory ?? ws.projectRootPath ?? "",
    project: ws.projectCustomName ?? ws.projectDisplayName ?? "",
    projectId: ws.projectId ?? null,
    parentWorkspaceId: ws.parentWorkspaceId ?? null,
    kind: ws.workspaceKind ?? "directory",
    branch: ws.worktreeSlug ?? ws.gitBranch ?? null,
    status: ws.status ?? "",
  };
}

/** Markdown to one line of plain text, for previews and search snippets. */
export function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    // Pictures and tables read badly as one line: "[이미지: 설명]", and table rows as "a · b · c".
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt: string) => (alt.trim() ? `[이미지: ${alt.trim()}]` : "[이미지]"))
    .replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)+\|?[ \t]*$/gm, "")
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_m, row: string) => ` ${row.split("|").map((c) => c.trim()).filter(Boolean).join(" · ")} `)
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, "$2")
    .replace(/\*\*|__/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first question of a question request ("질문: …"), or null for other requests. */
export function questionText(request: unknown): string | null {
  const qs = (request as { kind?: string; input?: { questions?: Array<{ question?: unknown }> } })?.input?.questions;
  if ((request as { kind?: string })?.kind !== "question" || !Array.isArray(qs)) return null;
  const first = qs.find((q) => typeof q?.question === "string")?.question as string | undefined;
  return first ? `${first}${qs.length > 1 ? ` 외 ${qs.length - 1}개` : ""}` : "질문";
}
