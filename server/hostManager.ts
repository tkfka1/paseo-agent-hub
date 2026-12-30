import type { BrowserHosts } from "./browserHost.js";
import { EventEmitter } from "node:events";
import type { PaseoApi } from "@getpaseo/client";
import { HostConnection } from "./hosts.js";
import { probeConnection, withPassword } from "./probe.js";
import { RestoreGate } from "./restoreGate.js";
import { HeldStore, TurnStore } from "./stores.js";
import { describeConnection, type HostStore, type SavedHost } from "./store.js";
import type { AgentView, HostView, WorkspaceView } from "./views.js";

type Any = Record<string, any>;

interface TimelineWatch {
  listeners: Set<(event: unknown) => void>;
  release: () => unknown;
}

export class HostManager extends EventEmitter {
  private readonly connections = new Map<string, HostConnection>();
  readonly held = new HeldStore((items) => this.emit("held", items));
  readonly turns = new TurnStore((items) => this.emit("turns", items));
  private readonly timelines = new Map<string, TimelineWatch>();

  constructor(
    private readonly store: HostStore,
    private readonly gate: RestoreGate = store.gate,
    /** The hub's own headless browser, offered to every daemon it connects to (off unless HUB_BROWSER=1). */
    readonly browserHosts: BrowserHosts | null = null,
  ) {
    super();
    this.setMaxListeners(0);
  }

  async start(): Promise<void> {
    for (const saved of await this.store.load()) this.spawn(saved);
  }

  /** Re-reads the saved host list from storage without touching live connections. */
  async reloadStore(): Promise<void> {
    await this.store.load();
  }

  /** Drops every connection and reconnects from storage (used after a restore). */
  async reload(): Promise<void> {
    await this.stop();
    await this.reloadStore();
    await this.start();
  }

  private spawn(saved: SavedHost): void {
    const connection = new HostConnection(saved, (event, payload) => this.emit(event, payload), this.held, this.turns, undefined, this.browserHosts);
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
    return this.gate.run(async () => {
      const { hostname } = await this.verify(input.connection);
      const saved = await this.store.add({ connection: input.connection, label: input.label.trim() || hostname || "" });
      this.spawn(saved);
      return this.connections.get(saved.id)!.view();
    });
  }

  async update(
    id: string,
    input: { label?: string; connection?: string; password?: string; enabled?: boolean },
  ): Promise<HostView> {
    return this.gate.run(async () => {
      const current = this.store.get(id);
      if (!current) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
      const existing = this.connections.get(id);
      const { password, ...patch } = input;
      if (password !== undefined && patch.connection === undefined) patch.connection = withPassword(current.connection, password);
      if (patch.connection !== undefined) await this.verify(patch.connection, id);
      const saved = await this.store.update(id, patch);
      const reconnect = patch.connection !== undefined || patch.enabled !== undefined;
      if (existing && reconnect) {
        await existing.stop();
        this.connections.delete(id);
        this.spawn(saved);
      } else if (existing) {
        existing.saved = saved;
        this.emit("host", existing.view());
      }
      const active = this.connections.get(id) ?? existing;
      if (active) return active.view();
      // A host with no live connection (for example stopped while this operation waited) still
      // has a saved view to return; a restore will reconnect it from the imported storage.
      return {
        id: saved.id,
        label: saved.label,
        target: describeConnection(saved.connection),
        enabled: saved.enabled,
        status: "offline",
        error: null,
        authFailure: null,
        serverId: null,
        hostname: null,
        version: null,
        agentCount: 0,
        health: { latencyMs: null, latencyMedianMs: null, latencyAt: null, onlineSince: null, lastDropAt: null, lastDropReason: null, drops: 0 },
      };
    });
  }

  async remove(id: string): Promise<void> {
    return this.gate.run(async () => {
      // Persist the removal first: on a non-committed storage failure the store rolls back and the
      // live connection must stay untouched (not stopped/deleted while the host still exists).
      await this.store.remove(id);
      const connection = this.connections.get(id);
      if (connection) {
        await connection.stop();
        this.connections.delete(id);
      }
      this.emit("host_rm", { hostId: id });
    });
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
    this.connections.clear();
  }
}
