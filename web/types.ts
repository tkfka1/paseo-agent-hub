type HostStatus = "connecting" | "online" | "offline" | "error" | "disabled";

export interface Host {
  id: string;
  label: string;
  target: string;
  enabled: boolean;
  status: HostStatus;
  error: string | null;
  authFailure: "password_required" | "incorrect_password" | null;
  serverId: string | null;
  hostname: string | null;
  version: string | null;
  agentCount: number;
  /** Providers that can take a message into a running turn (지금 끼어들기); null or missing: unknown. */
  steerProviders?: string[] | null;
  health?: {
    latencyMs: number | null;
    latencyMedianMs: number | null;
    latencyAt: string | null;
    onlineSince: string | null;
    lastDropAt: string | null;
    lastDropReason: string | null;
    drops: number;
  };
}

interface PermissionAction {
  id: string;
  label: string;
  behavior: "allow" | "deny";
  variant?: "primary" | "secondary" | "danger";
}

export interface PermissionRequest {
  id: string;
  name: string;
  kind: string;
  title?: string;
  description?: string;
  input?: Record<string, unknown>;
  actions?: PermissionAction[];
  /** Provider rule updates ("always allow …"), passed back as `updatedPermissions`. */
  suggestions?: Array<Record<string, unknown>>;
}

export interface Agent {
  hostId: string;
  id: string;
  title: string | null;
  provider: string;
  model: string | null;
  runtimeModel?: string | null;
  status: string;
  cwd: string;
  workspaceId: string | null;
  createdAt: string;
  updatedAt: string;
  lastUserMessageAt: string | null;
  requiresAttention: boolean;
  attentionReason: string | null;
  attentionTimestamp: string | null;
  pendingPermissions: PermissionRequest[];
  currentModeId: string | null;
  thinkingOptionId?: string | null;
  availableModes?: Array<{ id: string; label?: string; name?: string }>;
  parentAgentId: string | null;
  archivedAt: string | null;
  lastError: string | null;
  turnStartedAt?: string | null;
  /** Background work still running after the turn (shells, sub-agents). */
  backgroundRunning?: number;
  lastTurn?: { startedAt: string; endedAt: string } | null;
  toggles?: Array<{ key: string; label: string; description: string | null; on: boolean }>;
  queued?: Array<{ id: string; text: string; at: string; held?: boolean; hub?: boolean; images?: number; files?: number }>;
  /** What 이 메시지로 되돌리기 can restore for this agent. */
  rewind?: { conversation: boolean; files: boolean; both: boolean };
  preview: { role: "user" | "assistant"; text: string; at: string | null } | null;
  /** The last reply says the usage limit ran out. */
  quota?: { message: string; resetsAt: string | null } | null;
  /** The provider's login ran out: sign in again on that host. */
  needsLogin?: boolean;
}

export interface Workspace {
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

export interface BoardGroup {
  id: string;
  name: string;
  color: string;
  /** Hidden from the groups view (its agents too). */
  hidden?: boolean;
}

export interface Boards {
  groups: BoardGroup[];
  /** `${hostId}:a:${agentId}` or `${hostId}:w:${workspaceId}` → group id */
  assign: Record<string, string>;
  /** `${hostId}:${agentId}` → memo */
  notes?: Record<string, string>;
  /** Manual card order per box (group id or "unmapped") */
  order?: Record<string, string[]>;
  /** Starred agents, `${hostId}:${agentId}` */
  favorites?: string[];
  /** Agent whose chat sits beside the favorites list, `${hostId}:${agentId}` */
  controller?: string | null;
  /** Every saved controller; the shown one is `controller` */
  controllers?: string[];
}

export const GROUP_COLORS = ["blue", "green", "orange", "purple", "pink", "teal", "gray"];

export type TimelineItem =
  | { type: "user_message"; text: string; messageId?: string; images?: Array<{ path: string; fileName?: string; mimeType?: string }> }
  | { type: "assistant_message"; text: string; messageId?: string }
  | { type: "reasoning"; text: string }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      status: "running" | "completed" | "failed" | "canceled";
      error: unknown;
      detail: Record<string, any>;
    }
  | { type: "todo"; items: Array<{ text: string; completed: boolean; status?: string }> }
  | { type: "error"; message: string }
  | { type: "notification"; level: string; message: string }
  | { type: "compaction"; status: string }
  | { type: "provider_switch"; fromProvider: string; toProvider: string; fromModel?: string | null; toModel?: string | null }
  | { type: "plugin"; kind: string; data: unknown };

export interface TimelineEntry {
  item: TimelineItem;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

export interface Cursor {
  epoch: string;
  seq: number;
}

export interface TimelinePage {
  entries: TimelineEntry[];
  startCursor: Cursor | null;
  endCursor: Cursor | null;
  hasOlder: boolean;
  agent: Agent | null;
}

export interface ProviderInfo {
  provider: string;
  label: string;
  defaultModeId: string | null;
  modes: Array<{ id: string; label: string }>;
  models: Array<{ id: string; label: string; isDefault: boolean; thinkingOptions: Array<{ id: string; label: string }> }>;
}

export interface Terminal {
  id: string;
  workspaceId: string;
  cwd: string;
  name?: string;
}

export type Bucket = "attention" | "running" | "error" | "idle";

export function bucketOf(agent: Agent): Bucket {
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") return "attention";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  // The turn ended but background work (a shell, a sub-agent) is still going: still working, not "finished".
  if ((agent.backgroundRunning ?? 0) > 0 && agent.status !== "error") return "running";
  if (agent.requiresAttention) return "attention";
  if (agent.status === "error") return "error";
  return "idle";
}

/** Status words for an agent: "백그라운드 실행 2" when only background work is going. */
/** "한도 소진 · 6일 뒤 초기화" when the last reply said the usage limit ran out. */
export function quotaLabel(agent: Agent, now = Date.now()): string | null {
  if (agent.needsLogin && agent.status !== "running") return "로그인 필요";
  if (!agent.quota || agent.status === "running") return null;
  const ms = agent.quota.resetsAt ? Date.parse(agent.quota.resetsAt) - now : NaN;
  // The limit has reset since: it can be used again.
  if (agent.quota.resetsAt && !(ms > 0)) return null;
  if (!(ms > 0)) return "한도 소진";
  const h = Math.floor(ms / 3_600_000);
  return `한도 소진 · ${h >= 48 ? `${Math.round(h / 24)}일` : h >= 1 ? `${h}시간` : `${Math.max(1, Math.round(ms / 60_000))}분`} 뒤 초기화`;
}

export function statusLabel(agent: Agent): string {
  if (agent.pendingPermissions.length) return agent.pendingPermissions.every((p) => p.kind === "question") ? "질문" : `권한 요청 ${agent.pendingPermissions.length}`;
  const q = quotaLabel(agent);
  if (q) return q;
  const b = bucketOf(agent);
  if (b === "running" && agent.status !== "running" && agent.status !== "initializing" && (agent.backgroundRunning ?? 0) > 0)
    return `백그라운드 실행 ${agent.backgroundRunning}`;
  return BUCKET_LABEL[b];
}

export const BUCKETS: Bucket[] = ["attention", "running", "error", "idle"];
export const BUCKET_LABEL: Record<Bucket, string> = {
  attention: "확인 필요",
  running: "실행 중",
  error: "오류",
  idle: "대기",
};

export function agentKey(agent: { hostId: string; id: string }): string {
  return `${agent.hostId}:${agent.id}`;
}

export function lastActivity(agent: Agent): string {
  return agent.attentionTimestamp ?? agent.updatedAt ?? agent.createdAt;
}

/** 45초 · 3분 12초 · 48분 · 1시간 5분 */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 10) return s % 60 ? `${m}분 ${s % 60}초` : `${m}분`;
  if (m < 60) return `${m}분`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}시간 ${m % 60}분` : `${h}시간`;
}

/** "14:02" today, otherwise "12/7 14:02". */
export function formatClock(iso: string, now = Date.now()): string {
  const t = new Date(iso);
  const hm = t.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  return t.toDateString() === new Date(now).toDateString() ? hm : `${t.getMonth() + 1}/${t.getDate()} ${hm}`;
}

/**
 * Timing for an agent: while running, when the turn started and how long it has been going;
 * after it finished, how long the last turn took. Null when nothing is known.
 */
export function turnTiming(agent: Agent, now = Date.now()): { running: boolean; text: string; title: string } | null {
  if (agent.status === "running" && agent.turnStartedAt) {
    const start = Date.parse(agent.turnStartedAt);
    if (Number.isNaN(start)) return null;
    // Lists refresh their clock every ~30s, so the running time is shown in whole minutes.
    const m = Math.floor(Math.max(0, now - start) / 60_000);
    const text = m < 1 ? "방금 시작" : m < 60 ? `${m}분째` : `${Math.floor(m / 60)}시간 ${m % 60}분째`;
    return { running: true, text, title: `${formatClock(agent.turnStartedAt, now)} 시작` };
  }
  const t = agent.lastTurn;
  if (agent.status !== "running" && t) {
    const took = Date.parse(t.endedAt) - Date.parse(t.startedAt);
    if (!(took >= 0)) return null;
    return { running: false, text: `${formatDuration(took)} 걸림`, title: `${formatClock(t.startedAt, now)} 시작 · ${formatClock(t.endedAt, now)} 끝남` };
  }
  return null;
}

export function formatAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "";
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const seconds = Math.max(0, Math.round((now - time) / 1000));
  if (seconds < 60) return "방금";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}일 전`;
  return new Date(time).toISOString().slice(0, 10);
}

export const noteOf = (boards: Boards, hostId: string, agentId: string): string => boards.notes?.[`${hostId}:${agentId}`] ?? "";
