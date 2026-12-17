/**
 * The messages waiting for an agent that is busy, for one host.
 *
 * Two kinds. Paseo's own queue ("queue" sends: it holds them until the running turn ends); the hub
 * follows it through the daemon's queue subscription while the agent is busy. And messages the hub
 * keeps itself ("one at a time"): it hands Paseo the next one only after the agent finished the one
 * before, so each gets its own turn (Paseo would deliver everything it holds together).
 */
import type { AgentView } from "./views.js";
import { attachmentOptions, type HeldImages, type HeldStore } from "./stores.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>;

/** What the queue needs of the daemon client. */
export interface QueueClient {
  sendAgentMessage(agentId: string, text: string, options?: Any): Promise<unknown>;
  agentQueue(agentId: string): Any;
  withdrawAgentQueueItem(agentId: string, id: string): Promise<Any>;
  promoteAgentQueueItem(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<Any>;
}

export interface QueueDeps {
  /** The connection's client right now, or null while it is not connected. */
  client: () => QueueClient | null;
  /** The host's agents; an agent's `queued` is kept up to date here. */
  agents: Map<string, AgentView>;
  held: HeldStore;
  emit: (event: string, payload: unknown) => void;
  /** Sends a message through the connection (and starts following the queue when it is queued). */
  send: (agentId: string, text: string, options: Any) => Promise<unknown>;
}

const busy = (view: AgentView | undefined) => Boolean(view && (view.status === "running" || view.status === "initializing"));
const notConnected = () => Object.assign(new Error("Host is not connected"), { statusCode: 503 });

export class MessageQueue {
  private readonly queued = new Map<string, Array<{ id: string; text: string; at: string; held?: boolean }>>();
  private readonly subs = new Map<string, { stop: () => void; idleTimer?: NodeJS.Timeout }>();
  private readonly dispatching = new Map<string, number>();

  constructor(
    private readonly hostId: string,
    private readonly io: QueueDeps,
  ) {}

  /** Paseo's own queue first (it goes in next), then what the hub is holding back. */
  queuedOf(agentId: string): AgentView["queued"] {
    // Pictures and files stay on the hub; browsers only need to know how many there are.
    const hub = this.io.held.list(this.hostId, agentId).map(({ images, files, messageId: _id, ...q }) => ({ ...q, hub: true, ...(images?.length ? { images: images.length } : {}), ...(files?.length ? { files: files.length } : {}) }));
    return [...(this.queued.get(agentId) ?? []), ...hub];
  }

  /** Puts the current queue on the agent's view and tells the browsers. */
  private refresh(agentId: string): void {
    const view = this.io.agents.get(agentId);
    if (!view) return;
    const next = { ...view, queued: this.queuedOf(agentId) };
    this.io.agents.set(agentId, next);
    this.io.emit("agent", next);
  }

  /** Follows Paseo's queue for this agent. */
  watch(agentId: string): void {
    const client = this.io.client();
    if (!client || this.subs.has(agentId)) return;
    let store: Any;
    try {
      store = client.agentQueue(agentId);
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
      if (JSON.stringify(items) !== before) this.refresh(agentId);
      this.maybeUnwatch(agentId);
    };
    const unsubscribe = store.subscribe(apply);
    this.subs.set(agentId, { stop: unsubscribe });
    apply();
  }

  /** Stop following a queue once it is empty and the agent has been idle for a bit. */
  private maybeUnwatch(agentId: string): void {
    const sub = this.subs.get(agentId);
    if (!sub) return;
    clearTimeout(sub.idleTimer);
    if (busy(this.io.agents.get(agentId)) || this.queued.get(agentId)?.length) return;
    sub.idleTimer = setTimeout(() => {
      if (busy(this.io.agents.get(agentId)) || this.queued.get(agentId)?.length) return;
      sub.stop();
      this.subs.delete(agentId);
    }, 30_000);
  }

  /** Keeps a message here and hands it to Paseo when the agent is free. */
  hold(agentId: string, text: string, attached?: HeldImages): void {
    this.io.held.add(this.hostId, agentId, text, attached);
    this.refresh(agentId);
  }

  private dispatchNext(view: AgentView): void {
    const client = this.io.client();
    const next = this.io.held.list(this.hostId, view.id)[0];
    if (!next || !client) return;
    const idle = view.status === "idle" && !(view.pendingPermissions as unknown[]).length && !this.queued.get(view.id)?.length;
    const since = this.dispatching.get(view.id);
    if (!idle || (since && Date.now() - since < 20_000)) return;
    this.dispatching.set(view.id, Date.now());
    client
      .sendAgentMessage(view.id, next.text, {
        activeTurnBehavior: "queue",
        ...attachmentOptions(next),
      })
      .then(() => {
        this.io.held.remove(this.hostId, view.id, next.id);
        this.refresh(view.id);
      })
      .catch(() => this.dispatching.delete(view.id));
  }

  /** An agent changed: follow the queue of a busy one; for an idle one hand over the next held message. */
  settle(view: AgentView): void {
    if (busy(view)) {
      this.dispatching.delete(view.id);
      this.watch(view.id);
    } else {
      this.maybeUnwatch(view.id);
      this.dispatchNext(view);
    }
  }

  /** On connect, hand over anything held for agents that are already idle. */
  resumeHeld(): void {
    for (const view of this.io.agents.values()) if (this.io.held.list(this.hostId, view.id).length) this.dispatchNext(view);
  }

  async withdraw(agentId: string, id: string): Promise<boolean> {
    if (this.io.held.remove(this.hostId, agentId, id)) {
      this.refresh(agentId);
      return true;
    }
    const client = this.io.client();
    if (!client) throw notConnected();
    const r: Any = await client.withdrawAgentQueueItem(agentId, id);
    return Boolean(r?.withdrawn);
  }

  /** Send a held message right away: join the running turn, or stop it and start with this one. */
  async promote(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<boolean> {
    const client = this.io.client();
    if (!client) throw notConnected();
    const mine = this.io.held.list(this.hostId, agentId).find((q) => q.id === id);
    if (mine) {
      await client.sendAgentMessage(agentId, mine.text, {
        activeTurnBehavior: behavior,
        ...attachmentOptions(mine),
      });
      this.io.held.remove(this.hostId, agentId, id);
      this.refresh(agentId);
      return true;
    }
    const r: Any = await client.promoteAgentQueueItem(agentId, id, behavior);
    return Boolean(r?.promoted);
  }

  /**
   * Edit a held message in place: withdraw it and every message behind it, then queue the edited
   * text and the rest again in the same order (Paseo has no edit call).
   */
  async edit(agentId: string, id: string, text: string): Promise<void> {
    if (this.io.held.edit(this.hostId, agentId, id, text)) {
      this.refresh(agentId);
      return;
    }
    if (!this.io.client()) throw notConnected();
    const list = this.queued.get(agentId) ?? [];
    const at = list.findIndex((q) => q.id === id);
    if (at < 0) throw Object.assign(new Error("이미 전달되었거나 없는 메시지입니다."), { statusCode: 409 });
    const tail = list.slice(at);
    const taken: typeof tail = [];
    // If taking one of them out fails, put back what was already withdrawn, unchanged.
    try {
      for (const q of tail) {
        if (await this.withdraw(agentId, q.id)) taken.push(q);
        else if (q.id === id) throw Object.assign(new Error("이미 전달되기 시작한 메시지입니다."), { statusCode: 409 });
      }
    } catch (error) {
      for (const q of taken) await this.io.send(agentId, q.text, { activeTurnBehavior: "queue" }).catch(() => undefined);
      throw error;
    }
    const sent: typeof tail = [];
    try {
      for (const q of taken) {
        await this.io.send(agentId, q.id === id ? text : q.text, { activeTurnBehavior: "queue" });
        sent.push(q);
      }
    } catch (error) {
      // Best effort: send back the rest of the withdrawn messages, original text for the edited one.
      for (const q of taken.slice(sent.length)) await this.io.send(agentId, q.text, { activeTurnBehavior: "queue" }).catch(() => undefined);
      throw error;
    }
  }

  /** The connection went away: stop following and forget what Paseo held. */
  reset(): void {
    for (const sub of this.subs.values()) {
      clearTimeout(sub.idleTimer);
      try {
        sub.stop();
      } catch {
        /* connection already gone */
      }
    }
    this.subs.clear();
    this.queued.clear();
  }
}
