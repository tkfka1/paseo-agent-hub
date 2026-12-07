import { EventEmitter } from "node:events";
import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { authFailureOf, connectionFailureMessage, probeConnection, withPassword, type AuthFailure } from "./probe.js";
import { describeConnection, type HostStore, type SavedHost } from "./store.js";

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
}

/** The parts of a Paseo agent snapshot the browser needs. */
export interface AgentView {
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
  queued: Array<{ id: string; text: string; at: string; held?: boolean; hub?: boolean }>;
  /** Last chat message, for list cards. Filled in by the hub after the timeline is read. */
  preview: { role: "user" | "assistant"; text: string; at: string | null } | null;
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

type Any = Record<string, any>;

export function toAgentView(hostId: string, agent: Any): AgentView {
  return {
    hostId,
    id: agent.id,
    title: agent.title ?? null,
    provider: agent.provider,
    model: agent.model ?? null,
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
    queued: [],
  };
}

function toWorkspaceView(hostId: string, ws: Any): WorkspaceView {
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

const ALL_STATUSES = ["initializing", "idle", "running", "error", "closed"];

/** Markdown to one line of plain text, for previews and search snippets. */
function plain(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/^\s*(#{1,6}|[-*+]|\d+\.|>)\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, "$2")
    .replace(/\*\*|__/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export class HostConnection {
  status: HostStatus = "connecting";
  error: string | null = null;
  authFailure: AuthFailure | null = null;
  serverId: string | null = null;
  hostname: string | null = null;
  version: string | null = null;
  api: PaseoApi | null = null;
  readonly agents = new Map<string, AgentView>();
  readonly workspaces = new Map<string, WorkspaceView>();
  private client: ReturnType<typeof createHostClient> | null = null;
  private releases: Array<() => unknown> = [];
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private attempt = 0;

  constructor(
    public saved: SavedHost,
    private readonly emit: (event: string, payload: unknown) => void,
    private readonly held: HeldStore,
    private readonly turns: TurnStore,
  ) {}

  view(): HostView {
    return {
      id: this.saved.id,
      label: this.saved.label,
      target: describeConnection(this.saved.connection),
      enabled: this.saved.enabled,
      status: this.saved.enabled ? this.status : "disabled",
      error: this.error,
      authFailure: this.authFailure,
      serverId: this.serverId,
      hostname: this.hostname,
      version: this.version,
      agentCount: this.agents.size,
    };
  }

  private setStatus(status: HostStatus, error: string | null = null): void {
    this.status = status;
    this.error = error;
    this.emit("host", this.view());
  }

  start(): void {
    if (!this.saved.enabled) {
      this.setStatus("disabled");
      return;
    }
    this.stopped = false;
    void this.connect();
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    await this.teardown();
    this.setStatus("connecting");
    const client = createHostClient(this.saved.connection, {
      clientId: `agent-hub-web-${this.saved.id}`,
      clientType: "hub",
      connectTimeoutMs: 15_000,
      reconnect: { enabled: true, baseDelayMs: 1000, maxDelayMs: 30_000 },
    } as any);
    this.client = client;
    try {
      await client.connect();
    } catch (error) {
      await this.teardown();
      const auth = authFailureOf(error);
      this.authFailure = auth;
      this.setStatus(auth ? "error" : "offline", connectionFailureMessage(error));
      if (!auth) this.scheduleRetry();
      return;
    }
    if (this.stopped || this.client !== client) return;
    this.attempt = 0;
    this.authFailure = null;
    const info: Any | null = client.getLastServerInfoMessage();
    this.serverId = info?.serverId ?? null;
    this.hostname = info?.hostname ?? null;
    this.version = info?.version ?? info?.daemonVersion ?? null;
    this.api = createPaseoApi(client as any);
    this.releases.push(
      client.subscribeConnectionStatus((state: Any) => {
        if (this.client !== client) return;
        if (state.status === "connected") {
          this.authFailure = null;
          this.setStatus("online");
        }
        else if (state.status === "connecting") this.setStatus("connecting");
        else if (state.status === "disconnected") {
          const auth: AuthFailure | null =
            state.reason === "Password required" ? "password_required" : state.reason === "Incorrect password" ? "incorrect_password" : null;
          if (auth) {
            // The password changed on the daemon. Stop retrying and ask for the new one.
            this.authFailure = auth;
            this.setStatus("error", connectionFailureMessage({ reason: auth }));
            void this.teardown();
          } else {
            this.setStatus("offline", state.reason ? connectionFailureMessage(new Error(state.reason)) : null);
          }
        }
      }),
    );
    try {
      await this.observeDirectory(this.api);
      this.setStatus("online");
    } catch (error) {
      this.setStatus("error", error instanceof Error ? error.message : String(error));
    }
  }

  private readonly previews = new Map<string, { updatedAt: string; value: AgentView["preview"] }>();
  private readonly previewQueue = new Map<string, NodeJS.Timeout>();
  private previewBusy = 0;

  private withPreview(view: AgentView): AgentView {
    return { ...view, preview: this.previews.get(view.id)?.value ?? null, queued: this.queuedOf(view.id), lastTurn: this.turns.get(this.saved.id, view.id) };
  }

  /**
   * Messages Paseo holds until the running turn ends ("queue" sends). The hub follows each busy
   * agent's queue through the daemon's queue subscription and stops following once it is empty
   * and the agent is idle.
   */
  private readonly queued = new Map<string, Array<{ id: string; text: string; at: string; held?: boolean }>>();
  private readonly queueSubs = new Map<string, { stop: () => void; idleTimer?: NodeJS.Timeout }>();

  async send(agentId: string, text: string, options: Any): Promise<{ queued: boolean }> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const receipt: Any = await (this.client as Any).sendAgentMessage(agentId, text, options ?? {});
    const queued = receipt?.deliveryStatus === "queued";
    if (queued) this.watchQueue(agentId);
    return { queued };
  }

  private watchQueue(agentId: string): void {
    if (!this.client || this.queueSubs.has(agentId)) return;
    let store: Any;
    try {
      store = (this.client as Any).agentQueue(agentId);
    } catch {
      return; // host too old for queue sync
    }
    const apply = () => {
      const snap = store.getSnapshot();
      const data = snap?.data;
      const items = ((data?.items ?? []) as Any[])
        .slice()
        .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
        .map((q) => ({ id: q.id, text: String(q.text ?? ""), at: q.enqueuedAt ?? new Date().toISOString(), ...(data?.meta?.held ? { held: true } : {}) }));
      const before = JSON.stringify(this.queued.get(agentId) ?? []);
      if (items.length) this.queued.set(agentId, items);
      else this.queued.delete(agentId);
      if (JSON.stringify(items) !== before) this.refreshQueued(agentId);
      this.maybeUnwatch(agentId);
    };
    const unsubscribe = store.subscribe(apply);
    this.queueSubs.set(agentId, { stop: unsubscribe });
    apply();
  }

  /** Stop following a queue once it is empty and the agent has been idle for a bit. */
  private maybeUnwatch(agentId: string): void {
    const sub = this.queueSubs.get(agentId);
    if (!sub) return;
    clearTimeout(sub.idleTimer);
    const view = this.agents.get(agentId);
    const busy = view && (view.status === "running" || view.status === "initializing");
    if (busy || this.queued.get(agentId)?.length) return;
    sub.idleTimer = setTimeout(() => {
      const again = this.agents.get(agentId);
      if ((again && (again.status === "running" || again.status === "initializing")) || this.queued.get(agentId)?.length) return;
      sub.stop();
      this.queueSubs.delete(agentId);
    }, 30_000);
  }

  private refreshQueued(agentId: string): void {
    const view = this.agents.get(agentId);
    if (!view) return;
    const next = { ...view, queued: this.queuedOf(agentId) };
    this.agents.set(agentId, next);
    this.emit("agent", next);
  }

  /** Paseo's own queue first (it goes in next), then what the hub is holding back. */
  private queuedOf(agentId: string): AgentView["queued"] {
    const hub = this.held.list(this.saved.id, agentId).map((q) => ({ ...q, hub: true }));
    return [...(this.queued.get(agentId) ?? []), ...hub];
  }

  /**
   * "One at a time" queueing: the hub keeps messages and hands Paseo the next one only after the
   * agent has finished the previous turn, so each message gets its own turn (Paseo would deliver
   * everything it holds together).
   */
  hold(agentId: string, text: string): void {
    this.held.add(this.saved.id, agentId, text);
    this.refreshQueued(agentId);
  }

  private readonly dispatching = new Map<string, number>();
  private dispatchNext(view: AgentView): void {
    const next = this.held.list(this.saved.id, view.id)[0];
    if (!next || !this.client) return;
    const idle = view.status === "idle" && !(view.pendingPermissions as unknown[]).length && !this.queued.get(view.id)?.length;
    const since = this.dispatching.get(view.id);
    if (!idle || (since && Date.now() - since < 20_000)) return;
    this.dispatching.set(view.id, Date.now());
    (this.client as Any)
      .sendAgentMessage(view.id, next.text, { activeTurnBehavior: "queue" })
      .then(() => {
        this.held.remove(this.saved.id, view.id, next.id);
        this.refreshQueued(view.id);
      })
      .catch(() => this.dispatching.delete(view.id));
  }

  /** Follow the queue of every busy agent; idle ones are only checked when something was queued. */
  private settleQueued(view: AgentView): void {
    if (view.status === "running" || view.status === "initializing") {
      this.dispatching.delete(view.id);
      this.watchQueue(view.id);
    } else {
      this.maybeUnwatch(view.id);
      this.dispatchNext(view);
    }
  }

  /** On connect, hand over anything held for agents that are already idle. */
  private resumeHeld(): void {
    for (const view of this.agents.values()) if (this.held.list(this.saved.id, view.id).length) this.dispatchNext(view);
  }

  async withdrawQueued(agentId: string, id: string): Promise<boolean> {
    if (this.held.remove(this.saved.id, agentId, id)) {
      this.refreshQueued(agentId);
      return true;
    }
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const r: Any = await (this.client as Any).withdrawAgentQueueItem(agentId, id);
    return Boolean(r?.withdrawn);
  }

  /** Send a held message right away: join the running turn, or stop it and start with this one. */
  async promoteQueued(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<boolean> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const mine = this.held.list(this.saved.id, agentId).find((q) => q.id === id);
    if (mine) {
      await (this.client as Any).sendAgentMessage(agentId, mine.text, { activeTurnBehavior: behavior });
      this.held.remove(this.saved.id, agentId, id);
      this.refreshQueued(agentId);
      return true;
    }
    const r: Any = await (this.client as Any).promoteAgentQueueItem(agentId, id, behavior);
    return Boolean(r?.promoted);
  }

  /**
   * Edit a held message in place: withdraw it and every message behind it, then queue the edited
   * text and the rest again in the same order (Paseo has no edit call).
   */
  async editQueued(agentId: string, id: string, text: string): Promise<void> {
    if (this.held.edit(this.saved.id, agentId, id, text)) {
      this.refreshQueued(agentId);
      return;
    }
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const list = this.queued.get(agentId) ?? [];
    const at = list.findIndex((q) => q.id === id);
    if (at < 0) throw Object.assign(new Error("이미 전달되었거나 없는 메시지입니다."), { statusCode: 409 });
    const tail = list.slice(at);
    const taken: typeof tail = [];
    for (const q of tail) {
      if (await this.withdrawQueued(agentId, q.id)) taken.push(q);
      else if (q.id === id) throw Object.assign(new Error("이미 전달되기 시작한 메시지입니다."), { statusCode: 409 });
    }
    for (const q of taken) await this.send(agentId, q.id === id ? text : q.text, { activeTurnBehavior: "queue" });
  }


  /** Re-reads the end of the timeline when an agent changed, a few at a time and debounced. */
  private queuePreview(view: AgentView): void {
    const known = this.previews.get(view.id);
    if (known && known.updatedAt === view.updatedAt) return;
    clearTimeout(this.previewQueue.get(view.id));
    this.previewQueue.set(
      view.id,
      setTimeout(() => void this.loadPreview(view.id, view.updatedAt), view.status === "running" ? 4000 : 800),
    );
  }

  private async loadPreview(agentId: string, updatedAt: string): Promise<void> {
    this.previewQueue.delete(agentId);
    if (!this.api || this.stopped) return;
    if (this.previewBusy >= 4) {
      this.previewQueue.set(agentId, setTimeout(() => void this.loadPreview(agentId, updatedAt), 500));
      return;
    }
    this.previewBusy += 1;
    try {
      const page: Any = await this.api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 60, projection: "projected" } as any);
      const entries: Any[] = page.entries ?? [];
      let value: AgentView["preview"] = null;
      for (let i = entries.length - 1; i >= 0 && !value; i--) {
        const item = entries[i].item;
        if ((item?.type === "assistant_message" || item?.type === "user_message") && item.text?.trim()) {
          const text = plain(String(item.text));
          if (!text) continue;
          value = { role: item.type === "user_message" ? "user" : "assistant", text: text.slice(0, 280), at: entries[i].timestamp ?? null };
        }
      }
      this.previews.set(agentId, { updatedAt, value });
      const view = this.agents.get(agentId);
      if (view) {
        const next = { ...view, preview: value };
        this.agents.set(agentId, next);
        this.emit("agent", next);
      }
    } catch {
      /* agent gone or host busy; the next update retries */
    } finally {
      this.previewBusy -= 1;
    }
  }

  private readonly modeCache = new Map<string, { at: number; modes: unknown[] }>();

  /** Modes a provider offers, for agents that are not loaded (their availableModes is empty). Cached 10 min. */
  async providerModes(provider: string, cwd?: string): Promise<unknown[]> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const key = `${provider}:${cwd ?? ""}`;
    const hit = this.modeCache.get(key);
    if (hit && Date.now() - hit.at < 600_000) return hit.modes;
    const payload: Any = await (this.client as Any).listProviderModes(provider, cwd ? { cwd } : {});
    const modes: unknown[] = payload?.modes ?? payload?.availableModes ?? [];
    this.modeCache.set(key, { at: Date.now(), modes });
    return modes;
  }

  /** Searches the recent conversation of each agent (last 200 items). Results are cached per agent version. */
  private readonly searchCache = new Map<string, { updatedAt: string; text: Array<{ role: string; text: string; at: string | null }> }>();
  async searchAgents(needle: string, limit: number): Promise<Array<{ agentId: string; snippet: string; at: string | null }>> {
    if (!this.api) return [];
    const q = needle.toLowerCase();
    const views = [...this.agents.values()].filter((v) => !v.archivedAt);
    const results: Array<{ agentId: string; snippet: string; at: string | null }> = [];
    let next = 0;
    const worker = async () => {
      while (next < views.length && results.length < limit) {
        const view = views[next++];
        let cached = this.searchCache.get(view.id);
        if (!cached || cached.updatedAt !== view.updatedAt) {
          try {
            const page: Any = await this.api!.agents.ref(view.id).timeline.refetch({ direction: "tail", limit: 200, projection: "projected" } as any);
            const text = (page.entries ?? [])
              .filter((e: Any) => (e.item?.type === "assistant_message" || e.item?.type === "user_message") && e.item.text)
              .map((e: Any) => ({ role: e.item.type, text: String(e.item.text), at: e.timestamp ?? null }));
            cached = { updatedAt: view.updatedAt, text };
            this.searchCache.set(view.id, cached);
          } catch {
            continue;
          }
        }
        for (let i = cached.text.length - 1; i >= 0; i--) {
          const t = cached.text[i];
          const at = t.text.toLowerCase().indexOf(q);
          if (at < 0) continue;
          const start = Math.max(0, at - 50);
          const snippet = (start ? "…" : "") + plain(t.text.slice(start, at + q.length + 90));
          results.push({ agentId: view.id, snippet, at: t.at });
          break;
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return results.slice(0, limit);
  }

  /**
   * Reads an image the user attached to a message. Only paths that appear as images in this
   * agent's own timeline are served, so this cannot be used to read other files on the host.
   */
  async readImage(agentId: string, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
    if (!this.client || !this.api) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const page: Any = await this.api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 500, projection: "projected" } as any);
    const known = (page.entries ?? []).some(
      (e: Any) => e.item?.type === "user_message" && (e.item.images ?? []).some((img: Any) => img?.path === path),
    );
    if (!known) throw Object.assign(new Error("Not an image of this agent"), { statusCode: 404 });
    const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || "/";
    const file: Any = await (this.client as Any).readFile(dir, path, undefined, 20_000_000, 20_000);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(file.mime)) throw Object.assign(new Error("Not an image"), { statusCode: 415 });
    return { bytes: file.bytes, mime: file.mime };
  }

  /** Daemon facts for the Hosts page: version, uptime, providers with installed versions. */
  /**
   * Runs a short read-only command on the host in a throwaway Paseo terminal and returns what it printed.
   * The command prints `done` when finished, then sleeps so the output can be captured; the terminal is killed after.
   */
  async runProbe(command: string, args: string[], done: string, timeoutMs = 90_000): Promise<string> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const c = this.client as Any;
    // Paseo needs a workspace for a terminal, but the folder can be anything that exists. A workspace's
    // own folder may be gone, so use /tmp, or on Windows the folder of the most recently active agent.
    const recent = [...this.agents.values()]
      .filter((a) => a.cwd && !a.archivedAt && a.workspaceId && this.workspaces.has(a.workspaceId))
      .sort((x, y) => String(y.updatedAt ?? "").localeCompare(String(x.updatedAt ?? "")))[0];
    const ws = (recent?.workspaceId ? this.workspaces.get(recent.workspaceId) : null) ?? [...this.workspaces.values()].find((w) => w.directory) ?? null;
    if (!ws) throw new Error("이 호스트에 워크스페이스가 없어 조회할 수 없습니다.");
    const cwd = this.isWindows ? (recent?.cwd ?? ws.directory) : "/tmp";
    const r: Any = await c.createTerminal(cwd, "agent-hub usage", undefined, {
      workspaceId: ws.id,
      command,
      args,
      size: { rows: 60, cols: 400 },
    });
    const id = r?.terminal?.id;
    if (!id) throw new Error(r?.error || "터미널을 열지 못했습니다.");
    try {
      const until = Date.now() + timeoutMs;
      for (;;) {
        await new Promise((res) => setTimeout(res, 1500));
        const cap: Any = await c.captureTerminal(id, { start: 0, stripAnsi: true });
        const text = ((cap?.lines ?? []) as string[]).join("\n");
        if (text.includes(done)) return text;
        if (Date.now() > until) throw new Error("조회 시간이 초과됐습니다.");
      }
    } finally {
      await c.killTerminal(id).catch(() => {});
    }
  }

  /** True when the host's folders look like Windows paths. */
  get isWindows(): boolean {
    return [...this.workspaces.values()].some((w) => /^[a-zA-Z]:[\\/]/.test(w.directory));
  }

  /** Hosts this daemon is connected to (its own fleet), by serverId. */
  async fleetServerIds(): Promise<Set<string>> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const dir: Any = await (this.client as Any).listHosts();
    return new Set(((dir?.hosts ?? []) as Any[]).map((h) => h.serverId).filter(Boolean));
  }

  async addFleetHost(connection: string, label: string): Promise<Any> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    return (this.client as Any).addHost({ connection, label, sourceKey: "agent-hub" });
  }

  async daemonInfo(): Promise<unknown> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const c = this.client as Any;
    const status: Any = await c.getDaemonStatus();
    const providers = await Promise.all(
      ((status?.providers ?? []) as Any[]).map(async (p) => {
        if (!p.available) return { provider: p.provider, available: false, version: null, canUpdate: false };
        try {
          const r: Any = await c.inspectProviderInstallation(p.provider);
          return {
            provider: p.provider,
            available: true,
            version: r?.installation?.inspection?.version ?? null,
            canUpdate: Boolean(r?.installation?.canUpdate),
          };
        } catch {
          return { provider: p.provider, available: true, version: null, canUpdate: false };
        }
      }),
    );
    return {
      version: status?.version ?? null,
      startedAt: status?.startedAt ?? null,
      relay: Boolean(status?.relay?.enabled),
      tailscale: status?.tailscale?.state ?? null,
      providers,
    };
  }

  /** Maintenance calls on the daemon. Each one is a deliberate user action from the Hosts page. */
  async maintain(action: "check" | "update-provider" | "update-daemon" | "restart", provider?: string): Promise<unknown> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const c = this.client as Any;
    if (action === "check") return (await c.checkProviderUpdates(provider))?.updateCheck ?? null;
    if (action === "update-provider") return c.updateProvider(provider);
    if (action === "update-daemon") return c.updateDaemon();
    return c.restartServer("Requested from the agent hub");
  }

  /** On/off switches a new agent of this provider would offer (for example ACP "auto_accept"). */
  async providerToggles(provider: string, cwd: string): Promise<Array<{ key: string; label: string; description: string | null }>> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const r: Any = await (this.client as Any).listProviderControls({ provider, cwd });
    return ((r?.controls ?? []) as Any[])
      .filter((c) => c?.type === "toggle" && typeof c.key === "string")
      .map((c) => ({ key: c.key, label: c.label ?? c.key, description: c.description ?? null }));
  }

  private usageCache: { at: number; value: unknown } | null = null;
  /**
   * Provider plan limits from the daemon's usage reports (one per signed-in account), including the
   * ones that have no numbers and why. Older daemons only have the legacy list. Cached 2 minutes.
   */
  async providerUsage(force = false): Promise<unknown> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    if (!force && this.usageCache && Date.now() - this.usageCache.at < 120_000) return this.usageCache.value;
    const c = this.client as Any;
    let value: unknown;
    if (typeof c.listUsageReports === "function") {
      const r: Any = await c.listUsageReports({ forceRefresh: force });
      value = ((r?.reports ?? []) as Any[]).map((rep) => {
        const body = rep.report ?? {};
        const account = rep.account?.label ? ` (${rep.account.label})` : "";
        return {
          providerId: rep.sourceId,
          displayName: `${rep.sourceLabel ?? rep.sourceId}${account}`,
          status: body.status ?? "unknown",
          planLabel: body.planLabel ?? null,
          windows: body.windows ?? rep.lastSuccessful?.report?.windows ?? [],
          balances: body.balances ?? rep.lastSuccessful?.report?.balances ?? [],
          details: body.details ?? [],
          error:
            body.status === "available"
              ? null
              : body.status === "unavailable"
                ? body.problem?.kind === "expired"
                  ? "로그인 만료"
                  : body.problem?.kind === "no_quota"
                    ? `한도 정보 없음${body.problem.detail ? ` (${body.problem.detail})` : ""}`
                    : "조회 거부됨"
                : body.status === "not_fetched"
                  ? "아직 조회 안 됨"
                  : (body.error ?? "조회 실패"),
          fetchedAt: rep.successfulAt ?? rep.fetchedAt ?? null,
        };
      });
    } else {
      const payload: Any = await c.listProviderUsage();
      value = payload?.providers ?? [];
    }
    this.usageCache = { at: Date.now(), value };
    return value;
  }

  /**
   * Files in the agent's working folder. Paths are relative to it; the daemon refuses anything
   * outside it, so the hub never chooses the root itself.
   */
  async listFiles(agentId: string, path: string): Promise<unknown> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const cwd = this.agents.get(agentId)?.cwd;
    if (!cwd) throw Object.assign(new Error("Unknown agent"), { statusCode: 404 });
    const dir: Any = await (this.client as Any).listDirectory(cwd, path || ".");
    return { root: cwd, path: dir?.path ?? path, entries: dir?.entries ?? [] };
  }

  async readAgentFile(agentId: string, path: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string; size: number; kind: string }> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const cwd = this.agents.get(agentId)?.cwd;
    if (!cwd) throw Object.assign(new Error("Unknown agent"), { statusCode: 404 });
    const f: Any = await (this.client as Any).readFile(cwd, path, undefined, maxBytes, 30_000);
    return { bytes: f.bytes, mime: f.mime ?? "application/octet-stream", size: f.size ?? f.bytes?.length ?? 0, kind: f.kind ?? "binary" };
  }

  /** Counts from the last 500 timeline items. */
  async agentStats(agentId: string): Promise<{ messages: number; replies: number; tools: number; since: string | null; partial: boolean }> {
    if (!this.api) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const page: Any = await this.api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 500, projection: "projected" } as any);
    const entries: Any[] = page.entries ?? [];
    const count = (type: string) => entries.filter((e) => e.item?.type === type).length;
    return {
      messages: count("user_message"),
      replies: count("assistant_message"),
      tools: count("tool_call"),
      since: entries[0]?.timestamp ?? null,
      partial: Boolean(page.hasOlder),
    };
  }

  async setWorkspaceTitle(workspaceId: string, title: string | null): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    await (this.client as Any).setWorkspaceTitle(workspaceId, title);
  }

  /** Low-level daemon calls the high-level SDK does not expose. */
  /** Brings an archived agent back (Paseo's "reload agent"), with its conversation. */
  async unarchive(agentId: string): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    await (this.client as Any).refreshAgent(agentId);
  }

  async control(
    agentId: string | string[],
    action: { mode?: string; stop?: boolean; seen?: boolean; model?: string; thinking?: string | null },
  ): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const c = this.client as Any;
    const one = Array.isArray(agentId) ? agentId[0] : agentId;
    if (action.mode) await c.setAgentMode(one, action.mode);
    if (action.stop) await c.cancelAgent(one);
    if (action.model) await c.setAgentModel(one, action.model);
    if (action.thinking !== undefined) await c.setAgentThinkingOption(one, action.thinking);
    // Same as opening the agent in the Paseo app: clears "finished"/"error" attention.
    if (action.seen) await c.clearAgentAttention(agentId);
  }

  /** Renames an agent on its daemon (Paseo calls the display name "name"). */
  async rename(agentId: string, name: string): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    await (this.client as Any).updateAgent(agentId, { name });
  }

  private async observeDirectory(api: PaseoApi): Promise<void> {
    const hostId = this.saved.id;
    const agents = await api.agents.list({
      subscribe: {},
      filter: { statuses: ALL_STATUSES } as any,
      page: { limit: 200 },
    } as any);
    const applyAgents = (entries: Any[]) => {
      this.agents.clear();
      for (const entry of entries) this.agents.set(entry.agent.id, this.withPreview(toAgentView(hostId, entry.agent)));
      for (const view of this.agents.values()) this.queuePreview(view);
      this.emit("agents", { hostId, agents: [...this.agents.values()] });
      this.emit("host", this.view());
    };
    applyAgents(agents.entries);
    this.resumeHeld();
    agents.subscription.subscribe({
      snapshot: ({ entries }: Any) => applyAgents(entries),
      update: (message: Any) => {
        if (message.type !== "agent_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert") {
          const view = toAgentView(hostId, payload.agent);
          if (view.archivedAt) {
            this.agents.delete(view.id);
            this.emit("agent_rm", { hostId, agentId: view.id });
          } else {
            this.settleQueued(view);
            const before = this.agents.get(view.id);
            const started = before?.turnStartedAt ?? (before?.status === "running" ? before.lastUserMessageAt : null);
            if (before?.status === "running" && view.status !== "running" && started)
              this.turns.set(hostId, view.id, { startedAt: started, endedAt: new Date().toISOString() });
            const merged = this.withPreview(view);
            this.agents.set(view.id, merged);
            this.emit("agent", merged);
            this.queuePreview(merged);
          }
        } else if (payload.kind === "remove") {
          this.agents.delete(payload.agentId);
          this.emit("agent_rm", { hostId, agentId: payload.agentId });
        }
        this.emit("host", this.view());
      },
    } as any);
    this.releases.push(() => agents.subscription.release());

    const workspaces = await api.workspaces.list({ subscribe: {} } as any);
    const applyWorkspaces = (entries: Any[]) => {
      this.workspaces.clear();
      for (const ws of entries) this.workspaces.set(ws.id, toWorkspaceView(hostId, ws));
      this.emit("workspaces", { hostId, workspaces: [...this.workspaces.values()] });
    };
    applyWorkspaces(workspaces.entries);
    workspaces.subscription.subscribe({
      snapshot: ({ entries }: Any) => applyWorkspaces(entries),
      update: (message: Any) => {
        if (message.type !== "workspace_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert") this.workspaces.set(payload.workspace.id, toWorkspaceView(hostId, payload.workspace));
        else if (payload.kind === "remove") this.workspaces.delete(payload.id);
        this.emit("workspaces", { hostId, workspaces: [...this.workspaces.values()] });
      },
    } as any);
    this.releases.push(() => workspaces.subscription.release());
  }

  private async teardown(): Promise<void> {
    for (const release of this.releases.splice(0)) {
      try {
        await release();
      } catch {
        /* already gone */
      }
    }
    for (const sub of this.queueSubs.values()) {
      clearTimeout(sub.idleTimer);
      try {
        sub.stop();
      } catch {
        /* connection already gone */
      }
    }
    this.queueSubs.clear();
    this.queued.clear();
    const client = this.client;
    this.client = null;
    this.api = null;
    if (client) await client.close().catch(() => undefined);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    await this.teardown();
    const hadAgents = this.agents.size > 0;
    this.agents.clear();
    this.workspaces.clear();
    if (hadAgents) this.emit("agents", { hostId: this.saved.id, agents: [] });
  }
}

interface TimelineWatch {
  listeners: Set<(event: unknown) => void>;
  release: () => unknown;
}

/** Messages the hub holds back to hand over one turn at a time; persisted by the caller. */
/** How long each agent's last turn took, kept across restarts (storage key `turns`). */
export class TurnStore {
  private items: Record<string, { startedAt: string; endedAt: string }> = {};
  constructor(private readonly save: (items: TurnStore["items"]) => void) {}
  load(items: TurnStore["items"] | undefined): void {
    this.items = items ?? {};
  }
  get(hostId: string, agentId: string): { startedAt: string; endedAt: string } | null {
    return this.items[`${hostId}:${agentId}`] ?? null;
  }
  set(hostId: string, agentId: string, turn: { startedAt: string; endedAt: string }): void {
    if (!(Date.parse(turn.endedAt) >= Date.parse(turn.startedAt))) return;
    this.items[`${hostId}:${agentId}`] = turn;
    // Keep the newest 1000.
    const keys = Object.keys(this.items);
    if (keys.length > 1000)
      for (const k of keys.sort((a, b) => this.items[a].endedAt.localeCompare(this.items[b].endedAt)).slice(0, keys.length - 1000)) delete this.items[k];
    this.save(this.items);
  }
  forgetHost(hostId: string): void {
    for (const k of Object.keys(this.items)) if (k.startsWith(`${hostId}:`)) delete this.items[k];
    this.save(this.items);
  }
}

export class HeldStore {
  private items: Record<string, Array<{ id: string; text: string; at: string }>> = {};
  constructor(private readonly save: (items: HeldStore["items"]) => void) {}
  load(items: HeldStore["items"] | undefined): void {
    this.items = items ?? {};
  }
  private key = (hostId: string, agentId: string) => `${hostId}:${agentId}`;
  list(hostId: string, agentId: string) {
    return this.items[this.key(hostId, agentId)] ?? [];
  }
  add(hostId: string, agentId: string, text: string): void {
    const k = this.key(hostId, agentId);
    (this.items[k] ??= []).push({ id: `h_${Math.random().toString(36).slice(2, 10)}`, text, at: new Date().toISOString() });
    this.save(this.items);
  }
  remove(hostId: string, agentId: string, id: string): boolean {
    const k = this.key(hostId, agentId);
    const before = this.items[k]?.length ?? 0;
    this.items[k] = (this.items[k] ?? []).filter((q) => q.id !== id);
    if (!this.items[k].length) delete this.items[k];
    const changed = (this.items[k]?.length ?? 0) !== before;
    if (changed) this.save(this.items);
    return changed;
  }
  edit(hostId: string, agentId: string, id: string, text: string): boolean {
    const item = this.items[this.key(hostId, agentId)]?.find((q) => q.id === id);
    if (!item) return false;
    item.text = text;
    this.save(this.items);
    return true;
  }
  forgetHost(hostId: string): void {
    for (const k of Object.keys(this.items)) if (k.startsWith(`${hostId}:`)) delete this.items[k];
    this.save(this.items);
  }
}

export class HostManager extends EventEmitter {
  private readonly connections = new Map<string, HostConnection>();
  readonly held = new HeldStore((items) => this.emit("held", items));
  readonly turns = new TurnStore((items) => this.emit("turns", items));
  private readonly timelines = new Map<string, TimelineWatch>();

  constructor(private readonly store: HostStore) {
    super();
    this.setMaxListeners(0);
  }

  async start(): Promise<void> {
    for (const saved of await this.store.load()) this.spawn(saved);
  }

  /** Drops every connection and reconnects from storage (used after a restore). */
  async reload(): Promise<void> {
    await this.stop();
    this.connections.clear();
    await this.start();
  }

  private spawn(saved: SavedHost): void {
    const connection = new HostConnection(saved, (event, payload) => this.emit(event, payload), this.held, this.turns);
    this.connections.set(saved.id, connection);
    connection.start();
  }

  hosts(): HostView[] {
    return [...this.connections.values()].map((connection) => connection.view());
  }

  agents(): AgentView[] {
    return [...this.connections.values()].flatMap((connection) => [...connection.agents.values()]);
  }

  workspaces(): WorkspaceView[] {
    return [...this.connections.values()].flatMap((connection) => [...connection.workspaces.values()]);
  }

  /** Returns a connected API for a host or throws a 503-style error. */
  async controlAgent(
    hostId: string,
    agentId: string | string[],
    action: { mode?: string; stop?: boolean; seen?: boolean; model?: string; thinking?: string | null },
  ): Promise<void> {
    const connection = this.connections.get(hostId);
    if (!connection) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    await connection.control(agentId, action);
  }

  /** Adds every other hub host to `hostId`'s own Paseo host list (skips ones it already has). */
  async linkHosts(hostId: string): Promise<Array<{ label: string; status: string; error?: string }>> {
    const target = this.connection(hostId);
    const have = await target.fleetServerIds();
    const out: Array<{ label: string; status: string; error?: string }> = [];
    for (const other of this.connections.values()) {
      if (other.saved.id === hostId) continue;
      if (other.serverId && have.has(other.serverId)) {
        out.push({ label: other.saved.label, status: "이미 연결됨" });
        continue;
      }
      try {
        const r = await target.addFleetHost(other.saved.connection, other.saved.label);
        out.push({ label: other.saved.label, status: r?.status ?? "추가됨", ...(r?.error?.message ? { error: r.error.message } : {}) });
      } catch (error) {
        out.push({ label: other.saved.label, status: "실패", error: (error as Error).message });
      }
    }
    return out;
  }

  connection(hostId: string): HostConnection {
    const connection = this.connections.get(hostId);
    if (!connection) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    return connection;
  }

  async renameAgent(hostId: string, agentId: string, name: string): Promise<void> {
    const connection = this.connections.get(hostId);
    if (!connection) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    await connection.rename(agentId, name);
  }

  api(hostId: string): PaseoApi {
    const connection = this.connections.get(hostId);
    if (!connection) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    if (!connection.api) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    return connection.api;
  }

  /** Connects once first, so password problems surface before anything is saved. */
  private async verify(connection: string, ignoreId?: string): Promise<{ hostname: string | null }> {
    const result = await probeConnection(connection);
    if (!result.ok) {
      throw Object.assign(new Error(result.message), {
        statusCode: result.code === "invalid_connection" ? 400 : 422,
        code: result.code,
        detail: result.detail,
      });
    }
    const duplicate = result.serverId
      ? [...this.connections.values()].find((c) => c.saved.id !== ignoreId && c.serverId === result.serverId)
      : undefined;
    if (duplicate) {
      throw Object.assign(new Error(`이미 "${duplicate.saved.label}"(으)로 추가된 서버입니다.`), { statusCode: 409, code: "duplicate" });
    }
    return { hostname: result.hostname };
  }

  async add(input: { label: string; connection: string }): Promise<HostView> {
    const { hostname } = await this.verify(input.connection);
    const saved = await this.store.add({ connection: input.connection, label: input.label.trim() || hostname || "" });
    this.spawn(saved);
    return this.connections.get(saved.id)!.view();
  }

  async update(
    id: string,
    input: { label?: string; connection?: string; password?: string; enabled?: boolean },
  ): Promise<HostView> {
    const current = this.store.get(id);
    if (!current) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    const { password, ...patch } = input;
    if (password !== undefined && patch.connection === undefined) patch.connection = withPassword(current.connection, password);
    if (patch.connection !== undefined) await this.verify(patch.connection, id);
    const saved = await this.store.update(id, patch);
    const existing = this.connections.get(id);
    const reconnect = patch.connection !== undefined || patch.enabled !== undefined;
    if (existing && reconnect) {
      await existing.stop();
      this.connections.delete(id);
      this.spawn(saved);
    } else if (existing) {
      existing.saved = saved;
      this.emit("host", existing.view());
    }
    return this.connections.get(id)!.view();
  }

  async remove(id: string): Promise<void> {
    await this.connections.get(id)?.stop();
    this.connections.delete(id);
    await this.store.remove(id);
    this.emit("host_rm", { hostId: id });
  }

  /** Shares one daemon timeline subscription per agent across browsers. */
  watchTimeline(hostId: string, agentId: string, listener: (event: unknown) => void): () => void {
    const key = `${hostId}:${agentId}`;
    let watch = this.timelines.get(key);
    if (!watch) {
      const listeners = new Set<(event: unknown) => void>();
      const unsubscribe = this.api(hostId).agents.ref(agentId).timeline.subscribe((update: Any) => {
        for (const fn of listeners) fn(update);
      });
      watch = { listeners, release: unsubscribe };
      this.timelines.set(key, watch);
    }
    watch.listeners.add(listener);
    return () => {
      const current = this.timelines.get(key);
      if (!current) return;
      current.listeners.delete(listener);
      if (current.listeners.size === 0) {
        this.timelines.delete(key);
        try {
          current.release();
        } catch {
          /* connection already closed */
        }
      }
    };
  }

  async stop(): Promise<void> {
    for (const watch of this.timelines.values()) watch.release();
    this.timelines.clear();
    await Promise.all([...this.connections.values()].map((connection) => connection.stop()));
  }
}
