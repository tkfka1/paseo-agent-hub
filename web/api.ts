import type { Agent, BoardGroup, Boards, Host, ProviderInfo, Terminal, TimelineItem, TimelinePage } from "./types";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly detail: string | null,
  ) {
    super(message);
  }
}

/** A file attached to a message: what the conversation shows for it. */
export type AttachedFile = { fileName: string; size: number; mimeType: string };

export type DirectConnection = { host: string; port: number; useTls: boolean; password?: string };

import { GateError, gateRequired, isGateResponse, probeGate } from "./gate";

/** Sent as text/plain instead of JSON (encrypted backups). */
class RawText {
  constructor(readonly text: string) {}
}

export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      redirect: "manual",
    headers: body === undefined ? undefined : { "content-type": body instanceof RawText ? "text/plain" : "application/json" },
      body: body === undefined ? undefined : body instanceof RawText ? body.text : JSON.stringify(body),
    });
  } catch (error) {
    // A CORS failure here usually means a sign-in proxy redirected the call; offline is something else.
    if (navigator.onLine !== false && (await probeGate()) === "gate") {
      gateRequired();
      throw new GateError();
    }
    throw error;
  }
  if (isGateResponse(response)) {
    gateRequired();
    throw new GateError();
  }
  const text = await response.text();
  if (!response.ok) {
    let message = text;
    let code: string | null = null;
    let detail: string | null = null;
    try {
      const parsed = JSON.parse(text);
      message = parsed.error ?? text;
      code = parsed.code ?? null;
      detail = parsed.detail ?? null;
    } catch {
      /* plain text */
    }
    // An expired session anywhere sends the app back to the login screen.
    if (response.status === 401 && code === "unauthorized") window.dispatchEvent(new Event("agent-hub:logged-out"));
    throw new ApiError(message || `${response.status} ${response.statusText}`, response.status, code, detail);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

const agentPath = (hostId: string, agentId: string) =>
  `/api/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}`;

/** Told when a host's providers were refreshed (the model pickers' cache follows). */
export const providersRefreshed = new Set<(hostId: string, providers: ProviderInfo[]) => void>();

export const api = {
  session: () => request<{ authenticated: boolean; account: boolean; passkeys?: boolean; username?: string | null }>("GET", "/api/session"),
  passkeys: () => request<{ passkeys: Array<{ id: string; name: string; createdAt: string; lastUsedAt: string | null }> }>("GET", "/api/passkeys"),
  mediaUrl: (hostId: string, agentId: string, path: string) => `./api/hosts/${encodeURIComponent(hostId)}/agents/${encodeURIComponent(agentId)}/media?path=${encodeURIComponent(path)}`,
  removePasskey: (id: string) => request<{ ok: boolean }>("DELETE", `/api/passkeys/${encodeURIComponent(id)}`),
  login: (token: string) => request<{ authenticated: boolean }>("POST", "/api/login", { token }),
  loginPassword: (username: string, password: string) => request<{ authenticated: boolean }>("POST", "/api/login", { username, password }),
  devices: () => request<{ devices: Array<{ id: string; device: string; ip: string; createdAt: string; lastSeenAt: string; current: boolean }> }>("GET", "/api/sessions"),
  revokeDevice: (id: string) => request<{ ok: boolean }>("DELETE", `/api/sessions/${encodeURIComponent(id)}`),
  revokeSessions: () => request<{ ok: true }>("POST", "/api/sessions/revoke", {}),
  setAccount: (username: string, password: string, current?: string) => request<{ ok: true; username: string }>("PUT", "/api/account", { username, password, current }),
  logout: () => request<{ authenticated: boolean }>("POST", "/api/logout"),
  addHost: (input: { label?: string; connection?: string; password?: string; direct?: DirectConnection }) => request<Host>("POST", "/api/hosts", input),
  updateHost: (id: string, patch: { label?: string; connection?: string; password?: string; enabled?: boolean }) =>
    request<Host>("PATCH", `/api/hosts/${encodeURIComponent(id)}`, patch),
  restore: (backup: unknown) =>
    request<{ restored: string[] }>("POST", "/api/backup/restore", typeof backup === "string" ? new RawText(backup) : backup),
  backupStatus: () =>
    request<{ scheduled: boolean; targets: string[]; encrypted: boolean; last: { at: string; ok: boolean; name?: string; error?: string } | null }>(
      "GET",
      "/api/backup/status",
    ),
  backupRun: () => request<{ name: string; targets: string[] }>("POST", "/api/backup/run"),
  setWorkspaceTitle: (hostId: string, workspaceId: string, title: string) =>
    request<void>("POST", `/api/hosts/${encodeURIComponent(hostId)}/workspaces/${encodeURIComponent(workspaceId)}/title`, { title }),
  localUsage: (refresh = false) => request<{ hosts: Array<UsageHost & { at: string | null }> }>("GET", `/api/usage/local${refresh ? "?refresh=1" : ""}`),
  usage: (refresh = false) => request<{ hosts: UsageHost[] }>("GET", `/api/usage${refresh ? "?refresh=1" : ""}`),
  stats: (hostId: string, agentId: string) =>
    request<{ messages: number; replies: number; tools: number; since: string | null; partial: boolean }>("GET", `${agentPath(hostId, agentId)}/stats`),
  rules: () => request<{ rules: AutoRule[]; log: AutoLogEntry[] }>("GET", "/api/auto-approve"),
  addRule: (rule: { scope: AutoRule["scope"]; tool: string; commandPrefix?: string }) => request<AutoRule>("POST", "/api/auto-approve", rule),
  setRule: (id: string, enabled: boolean) => request<void>("PATCH", `/api/auto-approve/${encodeURIComponent(id)}`, { enabled }),
  removeRule: (id: string) => request<void>("DELETE", `/api/auto-approve/${encodeURIComponent(id)}`),
  paseoNotes: () => request<PaseoNotes>("GET", "/api/patchnotes/paseo"),
  hostInfo: (hostId: string) => request<HostInfo>("GET", `/api/hosts/${encodeURIComponent(hostId)}/info`),
  tools: () => request<ToolsView>("GET", "/api/tools"),
  plugins: (hostId: string) => request<PluginsView>("GET", `/api/hosts/${encodeURIComponent(hostId)}/plugins`),
  pluginAction: (hostId: string, id: string, action: "enable" | "disable" | "reload") => request<PluginsView>("POST", `/api/hosts/${encodeURIComponent(hostId)}/plugins/${encodeURIComponent(id)}/${action}`, {}),
  pluginLogs: (hostId: string, id: string) => request<{ logs: Array<{ at: string; stream: string; message: string }> }>("GET", `/api/hosts/${encodeURIComponent(hostId)}/plugins/${encodeURIComponent(id)}/logs`),
  browserOpenTab: (hostId: string, agentId: string, url?: string) => request<{ browserId: string }>("POST", "/api/browser/tabs", { hostId, agentId, ...(url ? { url } : {}) }),
  browserTabs: () => request<{ tabs: BrowserTab[] }>("GET", "/api/browser/tabs"),
  browserInput: (id: string, action: BrowserInput) => request<{ ok: boolean }>("POST", `/api/browser/tabs/${encodeURIComponent(id)}/input`, action),
  browserCloseTab: (id: string) => request<{ closed: boolean }>("DELETE", `/api/browser/tabs/${encodeURIComponent(id)}`),
  browserHost: () => request<BrowserHostView>("GET", "/api/browser-host"),
  checkTools: (hostId?: string) => request<ToolsView>("POST", "/api/tools/check", hostId ? { hostId } : {}),
  toolJobs: () => request<{ jobs: ToolJob[] }>("GET", "/api/tool-jobs"),
  updatePaseo: (hostId: string) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/paseo/update`, {}),
  fleet: () => request<{ run: FleetRun | null }>("GET", "/api/tools/fleet"),
  updateAll: (includeBusy = false) => request<{ run: FleetRun }>("POST", "/api/tools/update-all", includeBusy ? { includeBusy } : {}),
  cancelFleet: () => request<{ run: FleetRun | null }>("POST", "/api/tools/fleet/cancel", {}),
  audit: (limit = 300) => request<{ entries: AuditEntry[] }>("GET", `/api/audit?limit=${limit}`),
  mcodexAccounts: (hostId: string) => request<{ accounts: McodexAccount[] }>("GET", `/api/hosts/${encodeURIComponent(hostId)}/mcodex/accounts`),
  mcodexPause: (hostId: string, account: number, paused: boolean) => request<{ ok: boolean }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/mcodex/pause`, { account, paused }),
  cancelToolJob: (id: string) => request<{ job: ToolJob }>("POST", `/api/tool-jobs/${encodeURIComponent(id)}/cancel`, {}),
  mcodexLogin: (hostId: string, account?: number) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/mcodex/login`, account ? { account } : {}),
  mcodexDelete: (hostId: string, account: number, email: string) => request<{ ok: boolean; left: number }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/mcodex/delete`, { account, email }),
  mcodexManage: (hostId: string) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/mcodex/manage`, {}),
  loginTool: (hostId: string, provider: string, relogin = false) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/logins/${encodeURIComponent(provider)}`, relogin ? { relogin } : {}),
  sendLoginInput: (jobId: string, text: string) => request<{ ok: boolean }>("POST", `/api/tool-jobs/${encodeURIComponent(jobId)}/input`, { text }),
  installTool: (hostId: string, tool: string) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/tools/${encodeURIComponent(tool)}/install`, {}),
  updateTool: (hostId: string, tool: string) => request<{ job: ToolJob }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/tools/${encodeURIComponent(tool)}/update`, {}),
  maintain: (hostId: string, action: "check" | "update-provider" | "update-daemon" | "restart", provider?: string) =>
    request<{ result: Record<string, unknown> | null }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/maintain`, { action, provider }),
  settings: () => request<HubSettings>("GET", "/api/settings"),
  setSettings: (patch: Partial<{ notify: Partial<HubSettings["notify"]> }>) => request<HubSettings>("PATCH", "/api/settings", patch),
  setItemOrder: (box: string, keys: string[]) => request<void>("POST", "/api/boards/item-order", { box, keys }),
  providerToggles: (hostId: string, provider: string, cwd?: string) =>
    request<{ toggles: Array<{ key: string; label: string; description: string | null }> }>(
      "GET",
      `/api/hosts/${encodeURIComponent(hostId)}/providers/${encodeURIComponent(provider)}/toggles${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`,
    ),
  files: (hostId: string, agentId: string, path: string) =>
    request<{ root: string; path: string; entries: FileEntry[] }>("GET", `${agentPath(hostId, agentId)}/files?path=${encodeURIComponent(path)}`),
  file: (hostId: string, agentId: string, path: string) =>
    request<{ path: string; mime: string; size: number; kind: "text" | "image" | "binary"; truncated: boolean; text?: string }>(
      "GET",
      `${agentPath(hostId, agentId)}/file?path=${encodeURIComponent(path)}`,
    ),
  fileRawUrl: (hostId: string, agentId: string, path: string, download = false) =>
    `.${agentPath(hostId, agentId)}/file/raw?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`,
  pushKey: () => request<{ publicKey: string }>("GET", "/api/push/key"),
  pushStatus: (endpoint: string) => request<{ subscribed: boolean }>("POST", "/api/push/status", { endpoint }),
  pushSubscribe: (subscription: PushSubscriptionJSON, label?: string) =>
    request<void>("POST", "/api/push/subscribe", { subscription, label }),
  pushUnsubscribe: (endpoint: string) => request<void>("POST", "/api/push/unsubscribe", { endpoint }),
  pushTest: () => request<{ delivered: number }>("POST", "/api/push/test"),
  addGroup: (name: string, color?: string) => request<BoardGroup>("POST", "/api/boards/groups", { name, color }),
  updateGroup: (id: string, patch: { name?: string; color?: string; hidden?: boolean }) =>
    request<Boards>("PATCH", `/api/boards/groups/${encodeURIComponent(id)}`, patch),
  removeGroup: (id: string) => request<Boards>("DELETE", `/api/boards/groups/${encodeURIComponent(id)}`),
  orderGroups: (ids: string[]) => request<Boards>("POST", "/api/boards/order", { ids }),
  assign: (target: { kind: "agent" | "workspace"; hostId: string; id: string }, groupId: string | null) =>
    request<Boards>("POST", "/api/boards/assign", { ...target, groupId }),
  refreshProviders: (hostId: string) =>
    request<{ providers: ProviderInfo[]; others: Array<{ provider: string; label: string; status: string; error: string | null }>; at: string }>(
      "POST",
      `/api/hosts/${encodeURIComponent(hostId)}/providers/refresh`,
      {},
    ).then((r) => (providersRefreshed.forEach((fn) => fn(hostId, r.providers)), r)),
  removeHost: (id: string) => request<void>("DELETE", `/api/hosts/${encodeURIComponent(id)}`),
  archived: (hostId: string) => request<Agent[]>("GET", `/api/hosts/${encodeURIComponent(hostId)}/archived`),
  warm: (hostId: string, agentId: string) => request<{ started: boolean }>("POST", `${agentPath(hostId, agentId)}/warm`, {}),
  subagents: (hostId: string, agentId: string) => request<{ subagents: Subagent[] }>("GET", `${agentPath(hostId, agentId)}/subagents`),
  subagentTimeline: (hostId: string, agentId: string, subId: string) =>
    request<{ entries: Array<{ item: TimelineItem; timestamp: string; seq: number }>; hasOlder: boolean; error: string | null }>(
      "GET",
      `${agentPath(hostId, agentId)}/subagents/${encodeURIComponent(subId)}/timeline?limit=150`,
    ),
  timeline: (hostId: string, agentId: string, cursor?: unknown, fresh = false) =>
    request<TimelinePage>(
      "GET",
      `${agentPath(hostId, agentId)}/timeline?limit=150${cursor ? `&cursor=${encodeURIComponent(JSON.stringify(cursor))}` : ""}${fresh ? "&fresh=1" : ""}`,
    ),
  send: (
    hostId: string,
    agentId: string,
    text: string,
    images?: Array<{ mimeType: string; data: string }>,
    thumbs?: string[],
    behavior?: SendBehavior,
    oneByOne?: boolean,
    /** Ids of files uploaded with `uploadFile` for this agent. */
    files?: string[],
    /** Send it with another AI tool; the chat moves over to it. */
    switchTo?: { provider: string; model?: string },
  ) =>
    request<void>("POST", `${agentPath(hostId, agentId)}/send`, {
      text,
      ...(images?.length ? { images, thumbs } : {}),
      ...(files?.length ? { files } : {}),
      ...(behavior ? { behavior } : {}),
      ...(behavior === "queue" && oneByOne ? { oneByOne: true } : {}),
      ...(switchTo ? { switchTo } : {}),
    }),
  rewind: (hostId: string, agentId: string, messageId: string, mode: "conversation" | "files" | "both") => request<{ ok: boolean }>("POST", `${agentPath(hostId, agentId)}/rewind`, { messageId, mode }),
  reload: (hostId: string, agentId: string) => request<{ ok: boolean }>("POST", `${agentPath(hostId, agentId)}/reload`, {}),
  retry: (hostId: string, agentId: string) => request<{ text: string }>("POST", `${agentPath(hostId, agentId)}/retry`, {}),
  toolCall: (hostId: string, agentId: string, callId: string) => request<unknown>("GET", `${agentPath(hostId, agentId)}/tool/${encodeURIComponent(callId)}`),
  thumbs: (ids: string[]) => request<{ thumbs: Record<string, string[]>; files: Record<string, AttachedFile[]> }>("POST", "/api/thumbs", { ids }),
  providerModes: (hostId: string, provider: string, cwd?: string) =>
    request<{ modes: Array<{ id: string; label?: string; name?: string }> }>(
      "GET",
      `/api/hosts/${encodeURIComponent(hostId)}/providers/${encodeURIComponent(provider)}/modes${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`,
    ),
  search: (q: string) =>
    request<{ results: Array<{ hostId: string; agentId: string; snippet: string; at: string | null }> }>("GET", `/api/search?q=${encodeURIComponent(q)}`),
  permission: (
    hostId: string,
    agentId: string,
    body: {
      requestId: string;
      behavior: "allow" | "deny";
      selectedActionId?: string;
      message?: string;
      interrupt?: boolean;
      updatedPermissions?: Array<Record<string, unknown>>;
      updatedInput?: Record<string, unknown>;
    },
  ) => request<void>("POST", `${agentPath(hostId, agentId)}/permission`, body),
  renameAgent: (hostId: string, agentId: string, name: string) => request<void>("POST", `${agentPath(hostId, agentId)}/rename`, { name }),
  setMode: (hostId: string, agentId: string, modeId: string) => request<void>("POST", `${agentPath(hostId, agentId)}/mode`, { modeId }),
  stop: (hostId: string, agentId: string) => request<void>("POST", `${agentPath(hostId, agentId)}/stop`),
  setOptions: (hostId: string, agentId: string, patch: Record<string, boolean | string | null>) =>
    request<void>("POST", `${agentPath(hostId, agentId)}/options`, patch),
  withdrawQueued: (hostId: string, agentId: string, id: string) =>
    request<{ withdrawn: boolean }>("DELETE", `${agentPath(hostId, agentId)}/queued/${encodeURIComponent(id)}`),
  promoteQueued: (hostId: string, agentId: string, id: string, behavior: "steer" | "interrupt") =>
    request<{ promoted: boolean }>("POST", `${agentPath(hostId, agentId)}/queued/${encodeURIComponent(id)}/promote`, { behavior }),
  editQueued: (hostId: string, agentId: string, id: string, text: string) =>
    request<void>("PUT", `${agentPath(hostId, agentId)}/queued/${encodeURIComponent(id)}`, { text }),
  setModel: (hostId: string, agentId: string, body: { modelId?: string; thinkingOptionId?: string | null }) =>
    request<void>("POST", `${agentPath(hostId, agentId)}/model`, body),
  unarchive: (hostId: string, agentId: string) => request<void>("POST", `${agentPath(hostId, agentId)}/unarchive`),
  seen: (hostId: string, agentId: string) => request<void>("POST", `${agentPath(hostId, agentId)}/seen`),
  seenMany: (agents: Array<{ hostId: string; agentId: string }>) => request<void>("POST", "/api/seen", { agents }),
  scratch: () => request<{ text: string; at: string | null }>("GET", "/api/scratch"),
  setScratch: (text: string) => request<{ text: string; at: string }>("PUT", "/api/scratch", { text }),
  createController: (body: { hostId: string; provider: string; model: string }) =>
    request<{ hostId: string; agentId: string }>("POST", "/api/favorites/controller", body),
  briefController: () => request<unknown>("POST", "/api/favorites/brief", {}),
  decideControllerAction: (id: string, run: boolean) => request<{ result: string }>("POST", `/api/favorites/actions/${encodeURIComponent(id)}`, { run }),
  setController: (ref: { hostId: string; agentId: string } | null) => request<void>("PUT", "/api/boards/controller", ref ?? {}),
  decideAllControllerActions: (run: boolean, from?: string) => request<{ count: number }>("POST", "/api/favorites/actions", { run, ...(from ? { from } : {}) }),
  setFavoritesConfig: (patch: Partial<FavoritesConfig>) => request<FavoritesConfig>("PUT", "/api/favorites/config", patch),
  removeController: (key: string) => request<void>("DELETE", `/api/boards/controllers/${encodeURIComponent(key)}`),
  orderFavorites: (keys: string[]) => request<void>("PUT", "/api/boards/favorites", { keys }),
  setFavorite: (hostId: string, agentId: string, on: boolean) => request<void>("PUT", `${agentPath(hostId, agentId)}/favorite`, { on }),
  setNote: (hostId: string, agentId: string, text: string) => request<void>("PUT", `${agentPath(hostId, agentId)}/note`, { text }),
  archive: (hostId: string, agentId: string) => request<void>("POST", `${agentPath(hostId, agentId)}/archive`),
  providers: (hostId: string) => request<ProviderInfo[]>("GET", `/api/hosts/${encodeURIComponent(hostId)}/providers`),
  createAgent: (
    hostId: string,
    body: {
      provider: string;
      model: string;
      modeId?: string;
      thinkingOptionId?: string;
      workspaceId?: string;
      cwd?: string;
      prompt: string;
      options?: Record<string, boolean>;
    },
  ) => request<{ hostId: string; agentId: string }>("POST", `/api/hosts/${encodeURIComponent(hostId)}/agents`, body),
  terminals: (hostId: string, workspaceId: string) =>
    request<Terminal[]>("GET", `/api/hosts/${encodeURIComponent(hostId)}/workspaces/${encodeURIComponent(workspaceId)}/terminals`),
  createTerminal: (hostId: string, workspaceId: string) =>
    request<Terminal>("POST", `/api/hosts/${encodeURIComponent(hostId)}/workspaces/${encodeURIComponent(workspaceId)}/terminals`),
  killTerminal: (hostId: string, terminalId: string) =>
    request<void>("DELETE", `/api/hosts/${encodeURIComponent(hostId)}/terminals/${encodeURIComponent(terminalId)}`),
};

export interface UsageWindow {
  id: string;
  label: string;
  shortLabel?: string;
  usedPct?: number | null;
  remainingPct?: number | null;
  resetsAt?: string | null;
  tone?: string;
}
export interface UsageProvider {
  providerId: string;
  displayName: string;
  status: string;
  planLabel: string | null;
  windows: UsageWindow[];
  balances: Array<{ id: string; label: string; used?: number | null; remaining?: number | null; limit?: number | null; unit: string }>;
  details: Array<{ id: string; label: string; value: string }>;
  error?: string | null;
  /** Something to do about it on the hub, e.g. sign an mCodex account in again. */
  action?: { label: string; href: string };
}
export interface UsageHost {
  hostId: string;
  label: string;
  providers: UsageProvider[];
  error?: string;
}

export interface FavoritesConfig {
  notify: boolean;
  rules: Array<{ id: string; op: "send" | "stop" | "permission" | "*"; agent: string; from: string }>;
  scopes: Record<string, { wiki: string[] }>;
  routes: Array<{ from: string; to: string; kinds: { finished: boolean; error: boolean; permission: boolean } }>;
}

export interface AutoRule {
  id: string;
  enabled: boolean;
  scope: { type: "all" } | { type: "group"; id: string } | { type: "agent"; hostId: string; agentId: string };
  tool: string;
  commandPrefix?: string;
  createdAt: string;
}
export interface AutoLogEntry {
  at: string;
  ruleId: string;
  hostId: string;
  agentId: string;
  agentTitle: string | null;
  tool: string;
  summary: string;
}

export interface Subagent {
  id: string;
  parentSubagentId: string | null;
  provider: string;
  title: string | null;
  description: string | null;
  subtitle: string | null;
  status: "running" | "completed" | "failed" | "canceled";
  createdAt: string;
  updatedAt: string;
}
export interface PaseoNotes {
  latest: string | null;
  releases: Array<{ tag: string; version: string; date: string; body: string; url: string }>;
  fetchedAt: string | null;
  stale: boolean;
  error: string | null;
}
export interface HostInfo {
  version: string | null;
  startedAt: string | null;
  relay: boolean;
  tailscale: string | null;
  providers: Array<{ provider: string; available: boolean; version: string | null; canUpdate: boolean }>;
}
export interface HubSettings {
  notify: { permission: boolean; finished: boolean; error: boolean; updates: boolean };
}

/** While the agent is busy: wait for its turn to end, join the running turn, or stop it and start over. */
export type SendBehavior = "queue" | "steer" | "interrupt";

export interface FileEntry {
  name: string;
  path: string;
  kind: "file" | "directory" | "symlink" | string;
  size?: number;
  modifiedAt?: string;
}

/** One tool on a host, as the AI 도구 page shows it (server/tools.ts). */
export type McodexAccount = { number: number; label: string; plan: string | null; email: string | null; enabled: boolean; current: boolean; needsLogin: boolean; reason: string | null; paused: boolean };
export type LoginInfo = { mode: "device" | "paste" | "terminal"; url: string | null; code: string | null; waiting: boolean; signedIn: boolean; terminalId: string | null; hint: string | null; label: string };
export type ToolJob = { id: string; hostId: string; tool: string; kind: "install" | "update" | "login"; status: "running" | "succeeded" | "failed"; output: string; message: string | null; startedAt: string; finishedAt: string | null; login?: LoginInfo };
export type ToolRow = {
  id: string;
  label: string;
  installed: boolean;
  version: string | null;
  latest: string | null;
  update: "available" | "current" | "unknown";
  updateVia: "daemon" | "npm" | "native" | null;
  canInstall: boolean;
  /** The hub can sign this tool in (see server/logins.ts). */
  canLogin: boolean;
  note: string | null;
  installLine: string | null;
  updateLine: string | null;
  docs: string | null;
  job: ToolJob | null;
};
export type FleetStep = { kind: "paseo" | "tool"; tool: string | null; label: string; change: string | null; status: "waiting" | "running" | "done" | "failed" | "skipped"; message: string | null };
export type FleetHost = { hostId: string; label: string; status: FleetStep["status"]; steps: FleetStep[] };
export type FleetRun = { id: string; startedAt: string; finishedAt: string | null; status: "running" | "done" | "cancelled"; hosts: FleetHost[] };
export type AuditEntry = { id: string; at: string; action: string; actor?: string; ip?: string; detail?: Record<string, unknown> };
export type PluginItem = { id: string; name: string | null; description: string | null; enabled: boolean; status: string; source: string | null; error: string | null };
export type PluginsView = { unsupported: boolean; plugins: PluginItem[] };
export type BrowserTab = { browserId: string; hostId: string | null; hostLabel: string | null; agentId: string | null; agentTitle: string | null; workspaceId: string; url: string; title: string; openedAt: string; usedAt: string };
export type BrowserInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "type"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; deltaY: number; deltaX?: number }
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" }
  | { kind: "resize"; width: number; height: number; mobile?: boolean; scale?: number };
export type BrowserHostView = { enabled: boolean; problem: string | null; tabs: number; hosts: number; allowPrivate: boolean; mode: "remote" | "local" };
export type HostTools = { hostId: string; label: string; online: boolean; running: number; paseo: { version: string | null; latest: string | null; behind: boolean } | null; tools: ToolRow[]; error: string | null };
export type ToolsView = { hosts: HostTools[]; checkedAt: string | null };

export type UploadedInfo = { id: string; fileName: string; mimeType: string; size: number };

/**
 * Uploads a file to the agent's host through the hub, reporting how much the hub has received.
 * XMLHttpRequest, because fetch cannot report upload progress.
 */
export function uploadFile(hostId: string, agentId: string, file: File, onProgress: (sent: number) => void): { done: Promise<UploadedInfo>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<UploadedInfo>((resolve, reject) => {
    xhr.open("POST", `${agentPath(hostId, agentId)}/upload?name=${encodeURIComponent(file.name)}&type=${encodeURIComponent(file.type || "application/octet-stream")}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.responseType = "text";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    xhr.onerror = () => reject(new Error("서버에 연결하지 못했습니다."));
    xhr.onabort = () => reject(Object.assign(new Error("취소했습니다."), { aborted: true }));
    xhr.ontimeout = () => reject(new Error("시간이 너무 오래 걸립니다."));
    xhr.onload = () => {
      let parsed: { error?: string; code?: string } & Partial<UploadedInfo> = {};
      try {
        parsed = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON: a proxy page, or nothing */
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed.id) return resolve(parsed as UploadedInfo);
      if (xhr.status === 401 && parsed.code === "unauthorized") window.dispatchEvent(new Event("agent-hub:logged-out"));
      reject(new ApiError(parsed.error ?? (xhr.status === 413 ? "파일은 90MB까지 올릴 수 있습니다." : `올리지 못했습니다 (${xhr.status})`), xhr.status, parsed.code ?? null, null));
    };
    xhr.send(file);
  });
  return { done, abort: () => xhr.abort() };
}
