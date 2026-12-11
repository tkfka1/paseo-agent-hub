import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { authFailureOf, connectionFailureMessage, type AuthFailure } from "./probe.js";
import { describeConnection, type SavedHost } from "./store.js";
import { needsLogin, plain, quotaOf, toAgentView, toWorkspaceView, type AgentView, type HostHealth, type HostStatus, type HostView, type WorkspaceView } from "./views.js";
import { HeldStore, TurnStore, type HeldImages } from "./stores.js";
import * as ops from "./hostOps.js";
import type { HostRef, RawClient } from "./paseoShapes.js";

type Any = Record<string, any>;

/** Built-in Paseo providers whose sessions take a prompt into a running turn (steerActiveTurn). */
const STEER_BASES = new Set(["claude", "codex", "opencode", "pi", "omp"]);
/** Providers (configured and seen) that resolve, through `extends`, to one that can steer. */
export function steerProvidersOf(configured: Record<string, { extends?: string }>, seen: string[]): string[] {
  const base = (p: string, depth = 0): string => {
    const parent = configured[p]?.extends;
    return parent && parent !== p && depth < 8 ? base(parent, depth + 1) : p;
  };
  return [...new Set([...Object.keys(configured), ...seen, ...STEER_BASES])].filter((p) => STEER_BASES.has(base(p))).sort();
}

const ALL_STATUSES = ["initializing", "idle", "running", "error", "closed"];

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
  private pingTimer: NodeJS.Timeout | null = null;
  private providerTimer: NodeJS.Timeout | null = null;
  /** When providers were last refreshed by the hub, and what was still not ready. */
  providerRefresh: { at: string | null; notReady: string[] } = { at: null, notReady: [] };
  private pings: number[] = [];
  private steerProviders: string[] | null = null;
  readonly health: HostHealth = { latencyMs: null, latencyMedianMs: null, latencyAt: null, onlineSince: null, lastDropAt: null, lastDropReason: null, drops: 0 };

  constructor(
    public saved: SavedHost,
    private readonly emit: (event: string, payload: unknown) => void,
    private readonly held: HeldStore,
    private readonly turns: TurnStore,
    /** Replaceable in tests, so a connection can be exercised without a daemon. */
    private readonly make: { client: typeof createHostClient; api: typeof createPaseoApi } = { client: createHostClient, api: createPaseoApi },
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
      health: { ...this.health },
      steerProviders: this.steerProviders,
    };
  }

  private setStatus(status: HostStatus, error: string | null = null): void {
    const was = this.status;
    this.status = status;
    this.error = error;
    if (status === "online" && was !== "online") {
      this.health.onlineSince = new Date().toISOString();
      this.startPings();
      this.scheduleProviderRefresh(20_000);
    } else if (was === "online" && status !== "online") {
      this.health.onlineSince = null;
      this.stopPings();
      if (this.providerTimer) clearTimeout(this.providerTimer);
      if (status !== "disabled") {
        this.health.lastDropAt = new Date().toISOString();
        this.health.lastDropReason = error;
        this.health.drops += 1;
      }
    }
    this.emit("host", this.view());
  }

  /** Measures the round trip every minute while online. */
  private startPings(): void {
    this.stopPings();
    const beat = async () => {
      const c = this.client as Any;
      if (!c?.ping || this.status !== "online") return;
      try {
        const r = await c.ping({ timeoutMs: 10_000 });
        this.pings = [...this.pings, Math.round(r.rttMs)].slice(-10);
        const sorted = [...this.pings].sort((a, b) => a - b);
        this.health.latencyMs = Math.round(r.rttMs);
        this.health.latencyMedianMs = sorted[Math.floor(sorted.length / 2)];
        this.health.latencyAt = new Date().toISOString();
        this.emit("host", this.view());
      } catch {
        /* a lost link shows up as a status change */
      }
    };
    void beat();
    this.pingTimer = setInterval(() => void beat(), 60_000);
    this.pingTimer.unref();
  }
  /**
   * Providers that install or sign in after the daemon started stay missing until it looks again.
   * Look shortly after connecting, then every 6 hours, and every 30 minutes while one that is
   * installed (status "error" or "loading") is not ready. Not-installed ones ("unavailable") are left alone.
   */
  private scheduleProviderRefresh(delay: number): void {
    if (this.providerTimer) clearTimeout(this.providerTimer);
    this.providerTimer = setTimeout(() => void this.refreshProviders(), delay);
    this.providerTimer.unref();
  }
  async refreshProviders(): Promise<{ notReady: string[] }> {
    let notReady: string[] = [];
    try {
      if (!this.api || this.status !== "online") return { notReady };
      await this.api.providers.refresh();
      const snap: Any = await (this.api.providers as Any).waitForReady({ timeoutMs: 45_000 }).catch(() => this.api!.providers.snapshot());
      notReady = ((snap?.entries ?? []) as Any[]).filter((e) => e.enabled !== false && (e.status === "error" || e.status === "loading")).map((e) => e.provider);
      this.providerRefresh = { at: new Date().toISOString(), notReady };
      this.emit("providers", { hostId: this.saved.id });
    } catch {
      /* try again on the next round */
    } finally {
      if (this.status === "online") this.scheduleProviderRefresh(notReady.length ? 30 * 60_000 : 6 * 3_600_000);
    }
    return { notReady };
  }

  private stopPings(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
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
    const client = this.make.client(this.saved.connection, {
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
    this.api = this.make.api(client as any);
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
      void this.loadProviderFamilies();
      this.setStatus("online");
    } catch (error) {
      this.setStatus("error", error instanceof Error ? error.message : String(error));
    }
  }

  private readonly previews = new Map<string, { updatedAt: string; value: AgentView["preview"] }>();
  private readonly previewQueue = new Map<string, NodeJS.Timeout>();
  private previewBusy = 0;

  private withPreview(view: AgentView): AgentView {
    const preview = this.previews.get(view.id)?.value ?? null;
    return { ...view, preview, quota: this.quotaFrom(preview, view), needsLogin: view.status === "error" && needsLogin(view.lastError), queued: this.queuedOf(view.id), lastTurn: this.turns.get(this.saved.id, view.id) };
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
    const receipt: Any = await this.client.sendAgentMessage(agentId, text, options ?? {});
    const queued = receipt?.deliveryStatus === "queued";
    if (queued) this.watchQueue(agentId);
    return { queued };
  }

  private readonly warmedAt = new Map<string, number>();
  /**
   * Gets an agent's provider session going before the first message. A daemon that unloaded an idle
   * agent (Paseo's idle cleanup, or after a restart) otherwise reloads it only when a message arrives,
   * which can take many seconds. Listing the agent's slash commands loads it, as the Paseo app does
   * while typing. At most once per agent in 10 minutes; running agents are loaded already.
   */
  warm(agentId: string): boolean {
    const view = this.agents.get(agentId);
    if (!this.client || !view || view.archivedAt || view.status === "running" || view.status === "initializing") return false;
    const last = this.warmedAt.get(agentId) ?? 0;
    if (Date.now() - last < 600_000) return false;
    this.warmedAt.set(agentId, Date.now());
    void this.client.listCommands(agentId).catch(() => this.warmedAt.delete(agentId));
    return true;
  }

  private watchQueue(agentId: string): void {
    if (!this.client || this.queueSubs.has(agentId)) return;
    let store: Any;
    try {
      store = this.client.agentQueue(agentId);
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
    // Images stay on the hub; browsers only need to know how many there are.
    const hub = this.held.list(this.saved.id, agentId).map(({ images, messageId: _id, ...q }) => ({ ...q, hub: true, ...(images?.length ? { images: images.length } : {}) }));
    return [...(this.queued.get(agentId) ?? []), ...hub];
  }

  /**
   * "One at a time" queueing: the hub keeps messages and hands Paseo the next one only after the
   * agent has finished the previous turn, so each message gets its own turn (Paseo would deliver
   * everything it holds together).
   */
  hold(agentId: string, text: string, attached?: HeldImages): void {
    this.held.add(this.saved.id, agentId, text, attached);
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
    this.client
      .sendAgentMessage(view.id, next.text, {
        activeTurnBehavior: "queue",
        ...(next.images?.length ? { images: next.images, messageId: next.messageId } : {}),
      })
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
    const r: Any = await this.client.withdrawAgentQueueItem(agentId, id);
    return Boolean(r?.withdrawn);
  }

  /** Send a held message right away: join the running turn, or stop it and start with this one. */
  async promoteQueued(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<boolean> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const mine = this.held.list(this.saved.id, agentId).find((q) => q.id === id);
    if (mine) {
      await this.client.sendAgentMessage(agentId, mine.text, {
        activeTurnBehavior: behavior,
        ...(mine.images?.length ? { images: mine.images, messageId: mine.messageId } : {}),
      });
      this.held.remove(this.saved.id, agentId, id);
      this.refreshQueued(agentId);
      return true;
    }
    const r: Any = await this.client.promoteAgentQueueItem(agentId, id, behavior);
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
      const page = await ops.tailOf(this.api, agentId, 60);
      const entries = page.entries ?? [];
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
        const next = { ...view, preview: value, quota: this.quotaFrom(value, view) };
        this.agents.set(agentId, next);
        this.emit("agent", next);
      }
    } catch {
      /* agent gone or host busy; the next update retries */
    } finally {
      this.previewBusy -= 1;
    }
  }

  /** Only a reply counts, and only while the agent is not working on something new. */
  private quotaFrom(preview: AgentView["preview"], view: AgentView): AgentView["quota"] {
    // A turn that failed on the limit puts it in the error; one that "answered" puts it in the reply.
    if (view.status === "error" && view.lastError) {
      const q = quotaOf(view.lastError, view.updatedAt);
      if (q) return q;
    }
    return preview?.role === "assistant" ? quotaOf(preview.text, preview.at) : null;
  }

  private readonly modeCache = new Map<string, { at: number; modes: unknown[] }>();

  /** Modes a provider offers, for agents that are not loaded (their availableModes is empty). Cached 10 min. */
  async providerModes(provider: string, cwd?: string): Promise<unknown[]> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const key = `${provider}:${cwd ?? ""}`;
    const hit = this.modeCache.get(key);
    if (hit && Date.now() - hit.at < 600_000) return hit.modes;
    const payload: Any = await this.client.listProviderModes(provider, cwd ? { cwd } : {});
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
            const page = await ops.tailOf(this.api!, view.id, 200);
            const text = (page.entries ?? [])
              .filter((e) => (e.item?.type === "assistant_message" || e.item?.type === "user_message") && e.item.text)
              .map((e) => ({ role: String(e.item?.type), text: String(e.item?.text), at: e.timestamp ?? null }));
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

  /** A picture or video for the chat (see hostOps.readMedia for which paths). */
  async readMedia(agentId: string, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
    if (!this.api) throw ops.notConnected();
    return ops.readMedia(this.ref(), this.api, agentId, path);
  }

  /** An image the user attached to a message (only paths in this agent's own timeline). */
  async readImage(agentId: string, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
    if (!this.api) throw ops.notConnected();
    return ops.readImage(this.ref(), this.api, agentId, path);
  }

  /** Daemon facts for the Hosts page: version, uptime, providers with installed versions. */
  /** Runs a short read-only command on the host in a throwaway terminal and returns what it printed (see hostOps). */
  async runProbe(command: string, args: string[], done: string, timeoutMs = 90_000): Promise<string> {
    return ops.runProbe(this.ref(), command, args, done, timeoutMs);
  }

  /** What the operations in hostOps need; throws when the host is not connected. */
  private ref(): HostRef {
    if (!this.client) throw ops.notConnected();
    return { raw: this.client as unknown as RawClient, agents: this.agents, workspaces: this.workspaces, isWindows: this.isWindows };
  }

  /** Which providers can steer: built-in ones that can, and configured ones that extend them. */
  private async loadProviderFamilies(): Promise<void> {
    try {
      const r = (await this.client?.getDaemonConfig()) as { config?: { providers?: Record<string, { extends?: string }> } } | undefined;
      this.steerProviders = steerProvidersOf(r?.config?.providers ?? {}, [...new Set([...this.agents.values()].map((a) => a.provider))]);
      this.emit("host", this.view());
    } catch {
      this.steerProviders = null;
    }
  }

  /** True when the host's folders look like Windows paths. */
  get isWindows(): boolean {
    return [...this.workspaces.values()].some((w) => /^[a-zA-Z]:[\\/]/.test(w.directory));
  }

  /**
   * Streams a terminal like a real one: the daemon replays the screen (ANSI) and then sends live
   * output; `input` sends keystrokes as-is and `resize` follows the browser's terminal size.
   */
  openTerminal(
    terminalId: string,
    size: { rows: number; cols: number },
    onData: (data: Uint8Array) => void,
    onEnd: (reason: string) => void,
  ): { input: (data: string) => void; resize: (rows: number, cols: number) => void; close: () => void } {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const c = this.client as Any;
    const sub: Any = c.observeTerminal(
      terminalId,
      (event: Any) => {
        if (event.type === "output") onData(event.data);
        else if (event.type === "replay" && event.replay?.type === "data") onData(event.replay.data);
      },
      { restore: { mode: "full-snapshot", scrollbackLines: 2000, size } },
    );
    sub.subscribe({
      snapshot: () => {},
      update: (message: Any) => message?.type === "terminal_stream_exit" && onEnd(message.payload?.error ? "observe-failed" : "exited"),
      error: () => onEnd("error"),
    });
    c.sendTerminalInput(terminalId, { type: "resize", rows: size.rows, cols: size.cols, intent: "claim" });
    return {
      input: (data) => c.sendTerminalInput(terminalId, { type: "input", data }),
      resize: (rows, cols) => c.sendTerminalInput(terminalId, { type: "resize", rows, cols, intent: "update" }),
      close: () => void sub.release().catch(() => {}),
    };
  }

  /** Daemon facts for the Hosts page: version, uptime, providers with installed versions. */
  daemonInfo(): Promise<unknown> {
    return ops.daemonInfo(this.ref());
  }

  /** Maintenance calls on the daemon. Each one is a deliberate user action from the Hosts page. */
  maintain(action: "check" | "update-provider" | "update-daemon" | "restart", provider?: string): Promise<unknown> {
    return ops.maintain(this.ref(), action, provider);
  }

  /** On/off switches a new agent of this provider would offer (for example ACP "auto_accept"). */
  providerToggles(provider: string, cwd: string): Promise<Array<{ key: string; label: string; description: string | null }>> {
    return ops.providerToggles(this.ref(), provider, cwd);
  }

  private usageCache: { at: number; value: unknown } | null = null;
  /** Provider plan limits per signed-in account (see hostOps). Cached 2 minutes. */
  async providerUsage(force = false): Promise<unknown> {
    const ref = this.ref();
    if (!force && this.usageCache && Date.now() - this.usageCache.at < 120_000) return this.usageCache.value;
    const value = await ops.providerUsage(ref, force);
    this.usageCache = { at: Date.now(), value };
    return value;
  }

  /** Files in the agent's working folder; the daemon refuses anything outside it. */
  listFiles(agentId: string, path: string): Promise<unknown> {
    return ops.listFiles(this.ref(), agentId, path);
  }

  readAgentFile(agentId: string, path: string, maxBytes: number) {
    return ops.readAgentFile(this.ref(), agentId, path, maxBytes);
  }

  /** Subagents a provider started inside this agent. Older daemons without the feature give none. */
  async subagents(agentId: string) {
    return ops.listSubagents(this.ref(), agentId).catch((e: Error) => {
      if ((e as { statusCode?: number }).statusCode === 503) throw e;
      return [];
    });
  }

  subagentTimeline(agentId: string, subagentId: string, limit: number) {
    return ops.subagentTimeline(this.ref(), agentId, subagentId, limit);
  }

  /** Counts from the last 500 timeline items. */
  async agentStats(agentId: string) {
    if (!this.api) throw ops.notConnected();
    return ops.agentStats(this.api, agentId);
  }

  async setWorkspaceTitle(workspaceId: string, title: string | null): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    await this.client.setWorkspaceTitle(workspaceId, title);
  }

  /** Low-level daemon calls the high-level SDK does not expose. */
  /** Brings an archived agent back (Paseo's "reload agent"), with its conversation. */
  async unarchive(agentId: string): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    await this.client.refreshAgent(agentId);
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
    await this.client.updateAgent(agentId, { name });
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
    this.stopPings();
    if (this.providerTimer) clearTimeout(this.providerTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    await this.teardown();
    const hadAgents = this.agents.size > 0;
    this.agents.clear();
    this.workspaces.clear();
    if (hadAgents) this.emit("agents", { hostId: this.saved.id, agents: [] });
  }
}
