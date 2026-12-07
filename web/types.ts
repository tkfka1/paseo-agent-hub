export type HostStatus = "connecting" | "online" | "offline" | "error" | "disabled";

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
}

export interface PermissionAction {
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
  toggles?: Array<{ key: string; label: string; description: string | null; on: boolean }>;
  queued?: Array<{ id: string; text: string; at: string; held?: boolean; hub?: boolean }>;
  preview: { role: "user" | "assistant"; text: string; at: string | null } | null;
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
}

export interface Boards {
  groups: BoardGroup[];
  /** `${hostId}:a:${agentId}` or `${hostId}:w:${workspaceId}` → group id */
  assign: Record<string, string>;
  /** `${hostId}:${agentId}` → memo */
  notes?: Record<string, string>;
  /** Manual card order per box (group id or "unmapped") */
  order?: Record<string, string[]>;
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
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission" || agent.requiresAttention) return "attention";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "error") return "error";
  return "idle";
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
