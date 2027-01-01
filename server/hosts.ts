import { createPaseoApi, type PaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import { authFailureOf, connectionFailureMessage, type AuthFailure } from "./probe.js";
import { describeConnection, type SavedHost } from "./store.js";
import { needsLogin, plain, quotaOf, toAgentView, toWorkspaceView, type AgentView, type HostHealth, type HostStatus, type HostView, type WorkspaceView } from "./views.js";
import { HeldStore, TurnStore, type HeldImages, type UploadedFile } from "./stores.js";
import { MessageQueue, type QueueClient } from "./hostQueue.js";
import * as ops from "./hostOps.js";
import type { BrowserHosts } from "./browserHost.js";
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
  private readonly closedClients = new WeakSet<object>();
  private releases: Array<() => unknown> = [];
  private teardownChain: Promise<void> = Promise.resolve();
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private attempt = 0;
  /** Bumped by start/stop/password teardown so stale async connect/directory work cannot resurrect state. */
  private epoch = 0;
  /** True while the initial directory is ready; snapshots after a same-client reconnect can re-arm the queue. */
  private live = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private providerTimer: NodeJS.Timeout | null = null;
  /** When providers were last refreshed by the hub, and what was still not ready. */
  providerRefresh: { at: string | null; notReady: string[] } = { at: null, notReady: [] };
  private pings: number[] = [];
  private steerProviders: string[] | null = null;
  /** Messages waiting for a busy agent. */
  private readonly queue: MessageQueue;
  readonly health: HostHealth = { latencyMs: null, latencyMedianMs: null, latencyAt: null, onlineSince: null, lastDropAt: null, lastDropReason: null, drops: 0 };

  constructor(
    public saved: SavedHost,
    private readonly emit: (event: string, payload: unknown) => void,
    held: HeldStore,
    private readonly turns: TurnStore,
    /** Replaceable in tests, so a connection can be exercised without a daemon. */
    private readonly make: { client: typeof createHostClient; api: typeof createPaseoApi } = { client: createHostClient, api: createPaseoApi },
    private readonly browserHosts: BrowserHosts | null = null,
  ) {
    this.queue = new MessageQueue(saved.id, {
      client: () => this.client as unknown as QueueClient | null,
      agents: this.agents,
      held,
      emit,
      send: (agentId, text, options) => this.send(agentId, text, options),
    });
  }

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
      const epoch = this.epoch;
      if (!c?.ping || this.status !== "online") return;
      try {
        const r = await c.ping({ timeoutMs: 10_000 });
        if (!this.isCurrent(epoch, c) || this.status !== "online") return;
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
  /** Paseo plugins installed on this host. A Paseo too old for plugins answers with `unsupported: true`. */
  async plugins(): Promise<{ unsupported: boolean; plugins: Array<{ id: string; name: string | null; description: string | null; enabled: boolean; status: string; source: string | null; error: string | null }> }> {
    const c = this.client as Any | null;
    if (!c) throw ops.notConnected();
    if (typeof c.listPlugins !== "function") return { unsupported: true, plugins: [] };
    try {
      const list = (await c.listPlugins()) as Any[];
      return {
        unsupported: false,
        plugins: list.map((p) => ({ id: String(p.id), name: p.name ?? null, description: p.description ?? null, enabled: !!p.enabled, status: String(p.status ?? "disabled"), source: p.source ?? null, error: p.error ?? null })),
      };
    } catch (error) {
      if (/unknown|unsupported|not supported|invalid.*type/i.test((error as Error).message)) return { unsupported: true, plugins: [] };
      throw error;
    }
  }

  async managePlugin(pluginId: string, action: "enable" | "disable" | "reload"): Promise<void> {
    const c = this.client as Any | null;
    if (!c) throw ops.notConnected();
    if (action === "enable") await c.enablePlugin(pluginId);
    else if (action === "disable") await c.disablePlugin(pluginId);
    else await c.reloadPlugin(pluginId);
  }

  async pluginLogs(pluginId: string): Promise<Array<{ at: string; stream: string; message: string }>> {
    const c = this.client as Any | null;
    if (!c) throw ops.notConnected();
    const logs = (await c.getPluginLogs(pluginId)) as Any[];
    return logs.slice(-200).map((l) => ({ at: String(l.timestamp), stream: String(l.stream), message: String(l.message).slice(0, 2000) }));
  }

  async refreshProviders(): Promise<{ notReady: string[] }> {
    let notReady: string[] = [];
    const api = this.api;
    const epoch = this.epoch;
    try {
      if (!api || this.status !== "online") return { notReady };
      await api.providers.refresh();
      const snap: Any = await (api.providers as Any).waitForReady({ timeoutMs: 45_000 }).catch(() => api.providers.snapshot());
      if (!this.isCurrent(epoch, this.client) || this.status !== "online") return { notReady };
      notReady = ((snap?.entries ?? []) as Any[]).filter((e) => e.enabled !== false && (e.status === "error" || e.status === "loading")).map((e) => e.provider);
      this.providerRefresh = { at: new Date().toISOString(), notReady };
      this.emit("providers", { hostId: this.saved.id });
    } catch {
      /* try again on the next round */
    } finally {
      if (this.isCurrent(epoch, this.client) && this.status === "online") this.scheduleProviderRefresh(notReady.length ? 30 * 60_000 : 6 * 3_600_000);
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
    if (this.retryTimer) clearTimeout(this.retryTimer);
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private isCurrent(epoch: number, client?: unknown): boolean {
    return !this.stopped && this.epoch === epoch && (client === undefined || this.client === client);
  }

  private async closeClient(client: Any | null): Promise<void> {
    if (!client || this.closedClients.has(client)) return;
    this.closedClients.add(client);
    try {
      await client.close?.();
    } catch {
      /* already closed */
    }
  }

  private clearDirectory(): void {
    const hadAgents = this.agents.size > 0;
    const hadWorkspaces = this.workspaces.size > 0;
    this.agents.clear();
    this.workspaces.clear();
    for (const timer of this.previewQueue.values()) clearTimeout(timer);
    this.previewQueue.clear();
    if (hadAgents) this.emit("agents", { hostId: this.saved.id, agents: [] });
    if (hadWorkspaces) this.emit("workspaces", { hostId: this.saved.id, workspaces: [] });
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const epoch = ++this.epoch;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.teardown();
    if (!this.isCurrent(epoch)) return;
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
      if (this.client === client) await this.teardown();
      else await this.closeClient(client);
      if (!this.isCurrent(epoch)) return;
      const auth = authFailureOf(error);
      this.authFailure = auth;
      this.setStatus(auth ? "error" : "offline", connectionFailureMessage(error));
      if (!auth) this.scheduleRetry();
      return;
    }
    if (!this.isCurrent(epoch, client)) {
      if (this.client === client) await this.teardown();
      else await this.closeClient(client);
      return;
    }
    this.authFailure = null;
    const info: Any | null = client.getLastServerInfoMessage();
    this.serverId = info?.serverId ?? null;
    this.hostname = info?.hostname ?? null;
    this.version = info?.version ?? info?.daemonVersion ?? null;
    this.api = this.make.api(client as any);
    let ready = false;
    let disconnectedBeforeReady = false;
    const unsubscribeStatus = client.subscribeConnectionStatus((state: Any) => {
      if (!this.isCurrent(epoch, client)) return;
      if (state.status === "connected") {
        this.authFailure = null;
        if (ready) {
          this.setStatus("online");
          this.queue.rearm();
        }
      } else if (state.status === "connecting") {
        if (ready) this.setStatus("connecting");
      } else if (state.status === "disconnected") {
        const auth: AuthFailure | null =
          state.reason === "Password required" ? "password_required" : state.reason === "Incorrect password" ? "incorrect_password" : null;
        if (auth) {
          // The password changed on the daemon. Stop retrying and ask for the new one.
          this.authFailure = auth;
          this.setStatus("error", connectionFailureMessage({ reason: auth }));
          this.epoch += 1;
          void this.teardown();
        } else {
          if (!ready) disconnectedBeforeReady = true;
          this.queue.reset();
          this.setStatus("offline", state.reason ? connectionFailureMessage(new Error(state.reason)) : null);
        }
      }
    });
    this.releases.push(unsubscribeStatus);
    if (this.browserHosts) this.releases.push(this.browserHosts.attach(this.saved.id, client, this.saved.label || this.saved.id));
    try {
      const directoryReady = await this.observeDirectory(this.api, () => this.isCurrent(epoch, client));
      if (!directoryReady || disconnectedBeforeReady || !this.isCurrent(epoch, client)) {
        if (this.client === client) await this.teardown();
        else await this.closeClient(client);
        if (this.isCurrent(epoch) && disconnectedBeforeReady) {
          this.setStatus("offline", this.error ?? null);
          this.scheduleRetry();
        }
        return;
      }
    } catch (error) {
      if (this.client === client) await this.teardown();
      else await this.closeClient(client);
      if (!this.isCurrent(epoch)) return;
      const auth = authFailureOf(error);
      this.authFailure = auth;
      // Connected but the first directory read failed (daemon restarting, transient error): start over.
      this.setStatus("error", auth ? connectionFailureMessage(error) : error instanceof Error ? error.message : String(error));
      if (!auth) this.scheduleRetry();
      return;
    }
    if (!this.isCurrent(epoch, client)) {
      if (this.client === client) await this.teardown();
      else await this.closeClient(client);
      return;
    }
    this.attempt = 0;
    this.authFailure = null;
    ready = true;
    this.live = true;
    this.setStatus("online");
    void this.loadProviderFamilies(client, epoch);
  }

  private readonly previews = new Map<string, { updatedAt: string; value: AgentView["preview"] }>();
  private readonly previewQueue = new Map<string, NodeJS.Timeout>();
  private previewBusy = 0;

  private withPreview(view: AgentView): AgentView {
    const preview = this.previews.get(view.id)?.value ?? null;
    return { ...view, preview, quota: this.quotaFrom(preview, view), needsLogin: view.status === "error" && needsLogin(view.lastError), queued: this.queue.queuedOf(view.id), lastTurn: this.turns.get(this.saved.id, view.id) };
  }

  async send(agentId: string, text: string, options: Any): Promise<{ queued: boolean }> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    const receipt: Any = await this.client.sendAgentMessage(agentId, text, options ?? {});
    const queued = receipt?.deliveryStatus === "queued";
    if (queued) this.queue.watch(agentId);
    return { queued };
  }

  /**
   * Moves the chat to another AI tool (Claude → Kiro…) and sends this message there. Paseo carries the
   * conversation so far over to the new tool's session; the agent keeps its id, title and folder.
   */
  async switchProvider(agentId: string, text: string, to: { provider: string; model?: string; thinkingOptionId?: string }, options: Any): Promise<{ queued: boolean }> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    if ((this.client as Any).lastServerInfoMessage?.features?.providerSwitching !== true) {
      throw Object.assign(new Error("이 호스트의 Paseo가 오래돼 AI를 바꿀 수 없습니다. AI 도구에서 Paseo를 올려 주세요."), { statusCode: 409 });
    }
    const receipt: Any = await (this.client as Any).switchAgentProvider(agentId, {
      provider: to.provider,
      ...(to.model ? { model: to.model } : {}),
      ...(to.thinkingOptionId ? { thinkingOptionId: to.thinkingOptionId } : {}),
      text,
      ...(options ?? {}),
    });
    const queued = receipt?.deliveryStatus === "queued";
    if (queued) this.queue.watch(agentId);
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

  /** How many agents are working on this host right now (what an update of Paseo would stop). */
  runningAgents(): number {
    return [...this.agents.values()].filter((a) => !a.archivedAt && (a.status === "running" || a.status === "initializing")).length;
  }

  /** Types into a terminal of this host (a sign-in waiting for its code). */
  typeInto(terminalId: string, data: string): void {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    (this.client as unknown as { sendTerminalInput: (id: string, input: { type: "input"; data: string }) => void }).sendTerminalInput(terminalId, { type: "input", data });
  }

  /** Runs one of the hub's own install scripts on this host (see hostOps.runScript). */
  runScript(script: string, options: { marker: string; timeoutMs: number; onOutput: (text: string) => void; signal?: AbortSignal; onTerminal?: (terminalId: string) => void }): Promise<{ code: number | null; output: string; aborted?: boolean }> {
    return ops.runScript(this.ref(), script, options);
  }

  /** Adds a provider to the host's configuration unless it is there (see hostOps.ensureProviderConfig). */
  ensureProvider(id: string, config: Record<string, unknown>): Promise<boolean> {
    return ops.ensureProviderConfig(this.ref(), id, config);
  }

  /** The host's own updater for a provider, followed until it is done. */
  updateProviderAndWait(provider: string, options: { timeoutMs: number; onOutput: (text: string) => void }): Promise<string> {
    return ops.updateProviderAndWait(this.ref(), provider, options);
  }

  /** Takes the agent back to just before one of its user messages (the message and what came after are gone). */
  async rewind(agentId: string, messageId: string, mode: "conversation" | "files" | "both"): Promise<void> {
    if (!this.client) throw Object.assign(new Error("Host is not connected"), { statusCode: 503 });
    // The daemon says no either as an answer (ok: false) or as an error; both mean this message cannot be gone back to.
    const done: Any = await this.client.rewindAgent(agentId, messageId, mode).catch((error: Error) => ({ ok: false, error: error.message }));
    if (!done?.ok) throw Object.assign(new Error(done?.error || "되돌리지 못했습니다."), { statusCode: 409, code: "rewind_failed" });
  }

  // ---- messages waiting for a busy agent (hostQueue.ts) ----
  hold(agentId: string, text: string, attached?: HeldImages): void {
    this.queue.hold(agentId, text, attached);
  }
  withdrawQueued(agentId: string, id: string): Promise<boolean> {
    return this.queue.withdraw(agentId, id);
  }
  promoteQueued(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<boolean> {
    return this.queue.promote(agentId, id, behavior);
  }
  editQueued(agentId: string, id: string, text: string): Promise<void> {
    return this.queue.edit(agentId, id, text);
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

  /**
   * Stores a file the user dragged into a chat on this host (Paseo's file upload). Resolves to the
   * `uploaded_file` attachment to send with the message. A host too old for uploads never answers,
   * so this gives up after a while with a message that says why.
   */
  async uploadFile(bytes: Uint8Array, fileName: string, mimeType: string): Promise<UploadedFile> {
    if (!this.client) throw ops.notConnected();
    const limit = 60_000 + Math.ceil(bytes.byteLength / 1_000_000) * 4_000;
    let timer: NodeJS.Timeout | undefined;
    const answer = (await Promise.race([
      this.client.uploadFile({ fileName, mimeType, bytes }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("호스트가 파일을 받지 못했습니다. 이 호스트의 Paseo가 파일 올리기를 지원하는지(호스트 → 업데이트) 확인해 보세요."), { statusCode: 504, code: "upload_timeout" })), limit);
      }),
    ]).finally(() => clearTimeout(timer))) as { file: UploadedFile | null; error: string | null };
    if (!answer.file) throw Object.assign(new Error(answer.error || "호스트가 파일을 받지 못했습니다."), { statusCode: 502, code: "upload_failed" });
    return answer.file;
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
  private async loadProviderFamilies(client: Any, epoch: number): Promise<void> {
    try {
      const r = (await client.getDaemonConfig()) as { config?: { providers?: Record<string, { extends?: string }> } } | undefined;
      if (!this.isCurrent(epoch, client)) return;
      this.steerProviders = steerProvidersOf(r?.config?.providers ?? {}, [...new Set([...this.agents.values()].map((a) => a.provider))]);
      this.emit("host", this.view());
    } catch {
      if (this.isCurrent(epoch, client)) this.steerProviders = null;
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

  private async observeDirectory(api: PaseoApi, isCurrent: () => boolean): Promise<boolean> {
    const hostId = this.saved.id;
    const release = async (subscription: Any | null | undefined) => {
      if (!subscription?.release) return;
      try {
        await subscription.release();
      } catch {
        /* subscription already gone */
      }
    };
    const agents = await api.agents.list({
      subscribe: {},
      filter: { statuses: ALL_STATUSES } as any,
      page: { limit: 200 },
    } as any);
    if (!isCurrent()) {
      await release(agents.subscription);
      return false;
    }
    let workspaces: Any;
    try {
      workspaces = await api.workspaces.list({ subscribe: {} } as any);
    } catch (error) {
      await release(agents.subscription);
      throw error;
    }
    if (!isCurrent()) {
      await release(agents.subscription);
      await release(workspaces.subscription);
      return false;
    }
    // Both directory halves are in hand: apply and subscribe together, with no await in between,
    // so a stop/password teardown cannot leave half-applied state or a subscription outside releases.
    const applyAgents = (entries: Any[]) => {
      if (!isCurrent()) return;
      this.agents.clear();
      for (const entry of entries) this.agents.set(entry.agent.id, this.withPreview(toAgentView(hostId, entry.agent)));
      for (const view of this.agents.values()) this.queuePreview(view);
      this.emit("agents", { hostId, agents: [...this.agents.values()] });
      this.emit("host", this.view());
    };
    applyAgents(agents.entries);
    agents.subscription.subscribe({
      snapshot: ({ entries }: Any) => {
        applyAgents(entries);
        if (this.live) this.queue.rearm();
      },
      update: (message: Any) => {
        if (!isCurrent() || message.type !== "agent_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert") {
          const view = toAgentView(hostId, payload.agent);
          if (view.archivedAt) {
            this.agents.delete(view.id);
            this.emit("agent_rm", { hostId, agentId: view.id });
          } else {
            this.queue.settle(view);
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

    const applyWorkspaces = (entries: Any[]) => {
      if (!isCurrent()) return;
      this.workspaces.clear();
      for (const ws of entries) this.workspaces.set(ws.id, toWorkspaceView(hostId, ws));
      this.emit("workspaces", { hostId, workspaces: [...this.workspaces.values()] });
    };
    applyWorkspaces(workspaces.entries);
    workspaces.subscription.subscribe({
      snapshot: ({ entries }: Any) => applyWorkspaces(entries),
      update: (message: Any) => {
        if (!isCurrent() || message.type !== "workspace_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert") this.workspaces.set(payload.workspace.id, toWorkspaceView(hostId, payload.workspace));
        else if (payload.kind === "remove") this.workspaces.delete(payload.id);
        this.emit("workspaces", { hostId, workspaces: [...this.workspaces.values()] });
      },
    } as any);
    this.releases.push(() => workspaces.subscription.release());
    this.queue.resumeHeld();
    return true;
  }

  private teardown(): Promise<void> {
    const releases = this.releases.splice(0);
    const client = this.client;
    this.live = false;
    this.client = null;
    this.api = null;
    this.queue.reset();
    this.clearDirectory();
    const task = this.teardownChain.then(async () => {
      for (const release of releases) {
        try {
          await release();
        } catch {
          /* subscription already gone */
        }
      }
      await this.closeClient(client);
    });
    this.teardownChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.epoch += 1;
    this.stopPings();
    if (this.providerTimer) {
      clearTimeout(this.providerTimer);
      this.providerTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    await this.teardown();
  }
}
