/**
 * The messages waiting for an agent that is busy, for one host.
 *
 * Two kinds. Paseo's own queue ("queue" sends: it holds them until the running turn ends); the hub
 * follows it through the daemon's queue subscription while the agent is busy. And messages the hub
 * keeps itself ("one at a time"): it hands Paseo the next one only after the agent finished the one
 * before, so each gets its own turn (Paseo would deliver everything it holds together).
 */
import type { AgentView } from "./views.js";
import type { HeldImages, HeldStore, QueuedMessageSender, QueuedProviderSwitch } from "./stores.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>;

/** What the queue needs of the daemon client. */
export interface QueueClient {
  sendAgentMessage(agentId: string, text: string, options?: Any): Promise<unknown>;
  switchAgentProvider(agentId: string, options: Any): Promise<unknown>;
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

type QueueMeta = { sender?: QueuedMessageSender; providerSwitch?: QueuedProviderSwitch };
type QueuedItem = { id: string; text: string; at: string; held?: boolean; attachments?: unknown[] } & QueueMeta;
type Dispatch = { id: string; token: symbol };

type RestoreFailure = { item: QueueItemSnapshot; error: unknown; held: boolean; heldError?: unknown };
type QueueItemSnapshot = { id: string; text: string; at: string; held?: boolean; attachments?: unknown[] } & QueueMeta;
type Delivery = {
  id?: string;
  text: string;
  images?: HeldImages["images"];
  attachments?: unknown[];
} & QueueMeta;

const busy = (view: AgentView | undefined) => Boolean(view && (view.status === "running" || view.status === "initializing"));
const notConnected = () => Object.assign(new Error("Host is not connected"), { statusCode: 503 });
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class MessageQueue {
  private readonly queued = new Map<string, QueuedItem[]>();
  private readonly subs = new Map<string, { stop: () => void; idleTimer?: NodeJS.Timeout }>();
  /** Actual in-flight handovers to Paseo, keyed by agent. Not a timestamp guess: reset/reconnect clears it. */
  private readonly dispatching = new Map<string, Dispatch>();
  /** Per-agent serialization for edit/withdraw/promote so multi-request Paseo operations cannot interleave. */
  private readonly locks = new Map<string, Promise<void>>();
  private readonly pendingSettle = new Set<string>();

  constructor(
    private readonly hostId: string,
    private readonly io: QueueDeps,
  ) {}

  /** Paseo's own queue first (it goes in next), then what the hub is holding back. */
  queuedOf(agentId: string): AgentView["queued"] {
    // Pictures, files and send metadata stay on the hub; browsers only need the display fields.
    const paseo = (this.queued.get(agentId) ?? []).map(({ attachments: _attachments, sender: _sender, providerSwitch: _providerSwitch, ...q }) => q);
    const hub = this.io.held.list(this.hostId, agentId).map(({ images, files, attachments, messageId: _id, sender: _sender, providerSwitch: _providerSwitch, ...q }) => {
      const fileCount = (files?.length ?? 0) + (attachments?.length ?? 0);
      return {
        ...q,
        hub: true,
        ...(images?.length ? { images: images.length } : {}),
        ...(fileCount ? { files: fileCount } : {}),
      };
    });
    return [...paseo, ...hub];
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
        .map((q) => {
          const attachments = Array.isArray(q.attachments) && q.attachments.length ? q.attachments : undefined;
          const sender =
            q.sender && typeof q.sender === "object" && typeof q.sender.kind === "string" ? (q.sender as QueuedMessageSender) : undefined;
          const providerSwitch = q.providerSwitch && typeof q.providerSwitch === "object" ? (q.providerSwitch as QueuedProviderSwitch) : undefined;
          return {
            id: String(q.id),
            text: String(q.text ?? ""),
            at: q.enqueuedAt ?? new Date().toISOString(),
            ...(data?.meta?.held ? { held: true } : {}),
            ...(attachments ? { attachments } : {}),
            ...(sender ? { sender } : {}),
            ...(providerSwitch ? { providerSwitch } : {}),
          };
        });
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
    sub.idleTimer.unref?.();
  }

  /** Keeps a message here and hands it to Paseo when the agent is free. */
  hold(agentId: string, text: string, attached?: HeldImages): void {
    this.io.held.add(this.hostId, agentId, text, attached);
    this.refresh(agentId);
  }

  /** Converts a held item back into the Paseo send shape, keeping queued metadata. */
  private fromHeld(item: { id: string; text: string } & Partial<HeldImages>): Delivery {
    const attachments = [...(item.files ?? []), ...(item.attachments ?? [])];
    return {
      ...(item.messageId ? { id: item.messageId } : {}),
      text: item.text,
      ...(item.images?.length ? { images: item.images } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(item.sender ? { sender: item.sender } : {}),
      ...(item.providerSwitch ? { providerSwitch: item.providerSwitch } : {}),
    };
  }

  /** Sends one message with the API that preserves its queued sender/provider-switch semantics. */
  private async deliver(agentId: string, item: Delivery, behavior: "queue" | "steer" | "interrupt", throughConnection = false): Promise<unknown> {
    const sender = item.sender?.kind === "agent_message" ? item.sender : undefined;
    if (item.providerSwitch) {
      if (behavior !== "queue") throw conflict("프로바이더 전환 항목은 지금 보내기로 전달할 수 없습니다.");
      if (item.sender && item.sender.kind !== "user") throw conflict("발신자 정보가 있는 프로바이더 전환 항목은 다시 보낼 수 없습니다.");
      const client = this.io.client();
      if (!client) throw notConnected();
      const ps = item.providerSwitch;
      const result = (await client.switchAgentProvider(agentId, {
        provider: ps.provider,
        ...(ps.model !== undefined ? { model: ps.model } : {}),
        ...(ps.modeId !== undefined ? { modeId: ps.modeId } : {}),
        ...(ps.thinkingOptionId !== undefined ? { thinkingOptionId: ps.thinkingOptionId } : {}),
        ...(ps.providerOptions !== undefined ? { providerOptions: ps.providerOptions } : {}),
        text: item.text,
        ...(item.id ? { messageId: item.id } : {}),
        activeTurnBehavior: "queue",
        ...(item.images?.length ? { images: item.images } : {}),
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      })) as Any;
      if (result?.deliveryStatus === "queued") this.watch(agentId);
      return result;
    }
    const options: Any = {
      activeTurnBehavior: behavior,
      ...(item.id ? { messageId: item.id } : {}),
      ...(item.images?.length ? { images: item.images } : {}),
      ...(item.attachments?.length ? { attachments: item.attachments } : {}),
      ...(sender ? { sourceAgentId: sender.agentId, ...(sender.serverId ? { sourceAgentServerId: sender.serverId } : {}) } : {}),
    };
    if (throughConnection) return this.io.send(agentId, item.text, options);
    const client = this.io.client();
    if (!client) throw notConnected();
    const result = (await client.sendAgentMessage(agentId, item.text, options)) as Any;
    if (result?.deliveryStatus === "queued") this.watch(agentId);
    return result;
  }

  private dispatchNext(view: AgentView): void {
    if (this.locks.has(view.id) || this.dispatching.has(view.id)) return;
    const client = this.io.client();
    const next = this.io.held.list(this.hostId, view.id)[0];
    if (!next || !client) return;
    const idle = view.status === "idle" && !(view.pendingPermissions as unknown[]).length && !this.queued.get(view.id)?.length;
    if (!idle) return;
    const token = Symbol(view.id);
    this.dispatching.set(view.id, { id: next.id, token });
    const isCurrent = () => this.dispatching.get(view.id)?.token === token;
    void this.deliver(view.id, this.fromHeld(next), "queue").then(
      () => {
        if (!isCurrent()) return;
        this.dispatching.delete(view.id);
        this.io.held.remove(this.hostId, view.id, next.id);
        this.refresh(view.id);
      },
      () => {
        if (isCurrent()) this.dispatching.delete(view.id);
      },
    );
  }

  /** An agent changed: follow the queue of a busy one; for an idle one hand over the next held message. */
  settle(view: AgentView): void {
    if (this.locks.has(view.id)) {
      this.pendingSettle.add(view.id);
      return;
    }
    if (busy(view)) {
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

  /** After a reconnect, re-watch busy agents and hand held messages to idle ones. */
  rearm(): void {
    for (const view of this.io.agents.values()) this.settle(view);
  }

  /** Runs queued mutations for one agent one at a time; settles skipped while busy run afterwards. */
  private exclusive<T>(agentId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(agentId) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(agentId, tail);
    const finish = () => {
      if (this.locks.get(agentId) !== tail) return;
      this.locks.delete(agentId);
      if (this.pendingSettle.delete(agentId)) {
        const view = this.io.agents.get(agentId);
        if (view) this.settle(view);
      }
    };
    return run.then(
      (value) => {
        finish();
        return value;
      },
      (error: unknown) => {
        finish();
        throw error;
      },
    );
  }

  async withdraw(agentId: string, id: string): Promise<boolean> {
    return this.exclusive(agentId, async () => {
      const mine = this.io.held.list(this.hostId, agentId).find((q) => q.id === id);
      if (mine) {
        if (this.dispatching.get(agentId)?.id === id) return false;
        this.io.held.remove(this.hostId, agentId, id);
        this.refresh(agentId);
        return true;
      }
      const client = this.io.client();
      if (!client) throw notConnected();
      const r: Any = await client.withdrawAgentQueueItem(agentId, id);
      return Boolean(r?.withdrawn);
    });
  }

  /** Send a held message right away: join the running turn, or stop it and start with this one. */
  async promote(agentId: string, id: string, behavior: "steer" | "interrupt"): Promise<boolean> {
    return this.exclusive(agentId, async () => {
      const client = this.io.client();
      if (!client) throw notConnected();
      const mine = this.io.held.list(this.hostId, agentId).find((q) => q.id === id);
      if (mine) {
        if (this.dispatching.get(agentId)?.id === id) return false;
        await this.deliver(agentId, this.fromHeld(mine), behavior);
        this.io.held.remove(this.hostId, agentId, id);
        this.refresh(agentId);
        return true;
      }
      const r: Any = await client.promoteAgentQueueItem(agentId, id, behavior);
      return Boolean(r?.promoted);
    });
  }

  /** Why a queued item cannot be faithfully re-sent through the current Paseo client API, or null. */
  private unresendableLabel(item: QueueItemSnapshot): string | null {
    const sender = item.sender;
    if (sender && sender.kind !== "user") {
      if (sender.kind === "agent_message") {
        if (!sender.agentId) return "에이전트 메시지";
        if (item.providerSwitch) return "발신자 정보가 있는 프로바이더 전환";
        return null;
      }
      if (sender.kind === "agent_notification") return "에이전트 알림";
      if (sender.kind === "change_request_update") return "변경 요청 업데이트";
      return "지원하지 않는 발신자";
    }
    if (item.providerSwitch && !item.providerSwitch.provider) return "프로바이더 전환";
    return null;
  }

  private editUnsupported(label: string): Error {
    const error = conflict(
      `이 메시지나 뒤의 대기 항목에 수정할 수 없는 항목(${label})이 포함되어 있어 수정하지 않았습니다. 해당 항목을 삭제한 뒤 다시 시도해 주세요.`,
    );
    (error as Any).code = "queue_edit_unsupported";
    return error;
  }

  private heldAttachments(q: QueueItemSnapshot): HeldImages {
    const sender = q.sender && q.sender.kind !== "user" ? q.sender : undefined;
    return {
      ...(q.attachments?.length ? { attachments: q.attachments } : {}),
      ...(sender ? { sender } : {}),
      ...(q.providerSwitch ? { providerSwitch: q.providerSwitch } : {}),
      messageId: q.id,
    };
  }

  /**
   * Tries to put withdrawn items back in order. If a send fails, the failed item and the rest of
   * the suffix are prepended to held storage (in order) instead of being silently dropped.
   */
  private async restoreItems(agentId: string, items: QueueItemSnapshot[]): Promise<RestoreFailure[]> {
    const failures: RestoreFailure[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      try {
        await this.deliver(agentId, item, "queue", true);
      } catch (error) {
        const failure: RestoreFailure = { item, error, held: false };
        failures.push(failure);
        // Prepend from the end backwards so the suffix lands in held in its original order.
        for (let j = items.length - 1; j >= i; j--) {
          const rest = items[j];
          try {
            this.io.held.prepend(this.hostId, agentId, rest.text, this.heldAttachments(rest));
            if (j === i) failure.held = true;
          } catch (heldError) {
            if (j === i) failure.heldError = heldError;
            else failures.push({ item: rest, error: heldError, held: false });
          }
        }
        this.refresh(agentId);
        break;
      }
    }
    return failures;
  }

  /** Keeps the primary failure visible while aggregating rollback failures. */
  private rollbackError(primary: unknown, failures: RestoreFailure[]): Error {
    if (!failures.length) return primary instanceof Error ? primary : new Error(messageOf(primary));
    const parts = failures.map(({ item, error, held, heldError }) => {
      const fate = heldError ? `held fallback failed: ${messageOf(heldError)}` : held ? "moved to held" : "not restored";
      return `${item.id} (${fate}): ${messageOf(error)}`;
    });
    const error = new Error(`${messageOf(primary)}; rollback failed for ${failures.length} message(s): ${parts.join("; ")}`, { cause: primary });
    const source = primary as Any;
    if (source && typeof source === "object") {
      for (const key of ["statusCode", "code", "detail"]) if (source[key] !== undefined) (error as Any)[key] = source[key];
    }
    (error as Any).rollbackFailures = failures.map(({ item, error, held, heldError }) => ({
      id: item.id,
      held,
      error: messageOf(error),
      ...(heldError !== undefined ? { heldError: messageOf(heldError) } : {}),
    }));
    return error;
  }

  /**
   * Edit a queued message in place (Paseo has no edit call): withdraw the target and the suffix
   * behind it from the end backwards, then queue the edited text and the rest again in order.
   * Any failure restores what was withdrawn in its original order; if Paseo cannot take a restored
   * message back, it is kept in held storage so it is never silently lost.
   */
  async edit(agentId: string, id: string, text: string): Promise<void> {
    return this.exclusive(agentId, async () => {
      const heldItem = this.io.held.list(this.hostId, agentId).find((q) => q.id === id);
      if (heldItem) {
        if (this.dispatching.get(agentId)?.id === id) throw conflict("이미 전달되기 시작한 메시지입니다.");
        this.io.held.edit(this.hostId, agentId, id, text);
        this.refresh(agentId);
        return;
      }
      const client = this.io.client();
      if (!client) throw notConnected();
      const list = [...(this.queued.get(agentId) ?? [])];
      const at = list.findIndex((q) => q.id === id);
      if (at < 0) throw conflict("이미 전달되었거나 없는 메시지입니다.");
      const tail = list.slice(at);
      const unsupported = tail.map((q) => this.unresendableLabel(q)).find((label): label is string => label !== null);
      if (unsupported) throw this.editUnsupported(unsupported);
      const taken: QueueItemSnapshot[] = [];
      try {
        // Withdraw from the tail backwards so a partially withdrawn suffix can be re-appended in order.
        for (let i = tail.length - 1; i >= 0; i--) {
          const q = tail[i];
          const r: Any = await client.withdrawAgentQueueItem(agentId, q.id);
          if (!r?.withdrawn) {
            if (q.id === id) throw conflict("이미 전달되기 시작한 메시지입니다.");
            throw conflict("뒤의 대기 메시지가 이미 전달되기 시작해 수정할 수 없습니다.");
          }
          taken.unshift(q);
        }
      } catch (error) {
        const failures = await this.restoreItems(agentId, taken);
        throw this.rollbackError(error, failures);
      }
      let sentCount = 0;
      try {
        for (const q of taken) {
          await this.deliver(agentId, q.id === id ? { ...q, text } : q, "queue", true);
          sentCount += 1;
        }
      } catch (error) {
        const failures = await this.restoreItems(agentId, taken.slice(sentCount));
        throw this.rollbackError(error, failures);
      }
    });
  }

  /** The connection went away: stop following, forget Paseo's queue and drop stale in-flight sends. */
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
    this.dispatching.clear();
  }
}
