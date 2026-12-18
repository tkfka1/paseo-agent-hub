import * as webpush from "web-push";
import type { HostManager } from "./hostManager.js";
import { questionText, type AgentView } from "./views.js";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";

type Subscription = webpush.PushSubscription & { createdAt: string; label?: string };
type Vapid = { publicKey: string; privateKey: string };

type AlertKind = "permission" | "finished" | "error" | "updates";

/** Why an agent needs a person right now, or null. */
function attentionOf(agent: AgentView): string | null {
  const first = (agent.pendingPermissions as unknown[])[0];
  if (first) return questionText(first) ? "질문" : "권한 요청";
  if (agent.quota && agent.status !== "running") return "한도 소진";
  if (agent.status === "error") return "오류";
  // The turn ended but its background work is still going: not finished yet (alert when it is).
  if (agent.backgroundRunning > 0 && agent.attentionReason !== "permission") return null;
  if (agent.requiresAttention) return agent.attentionReason === "finished" ? "작업 완료" : "확인 필요";
  return null;
}
const KIND_OF: Record<string, AlertKind> = { 질문: "permission", "권한 요청": "permission", 오류: "error", "한도 소진": "error", "작업 완료": "finished", "확인 필요": "finished" };

/**
 * Web Push for "needs attention" transitions. VAPID keys and subscriptions live in the hub's storage.
 * The first state seen for an agent is the baseline, so a restart does not replay old alerts.
 */
export class Notifier {
  private subs: Subscription[] = [];
  private vapid!: Vapid;
  private readonly last = new Map<string, string | null>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private detach: (() => void) | null = null;
  private allow: (kind: AlertKind) => boolean = () => true;
  private stopped = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Bumped on restore so sends/cleanup started before it cannot write the restored subscription list. */
  private generation = 0;
  private pushQueue: Promise<void> = Promise.resolve();

  /** Whether this kind of alert is switched on (hub settings). */
  allows(kind: AlertKind): boolean {
    return this.allow(kind);
  }

  /** Which kinds of alerts are sent (hub settings). */
  setFilter(allow: (kind: AlertKind) => boolean): void {
    this.allow = allow;
  }

  constructor(
    private readonly storage: Storage,
    private readonly hostLabel: (hostId: string) => string,
    private readonly log: (msg: string, extra?: object) => void,
    private readonly gate: RestoreGate = new RestoreGate(),
  ) {}

  private clearTransient(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.last.clear();
  }

  /** Stops pre-restore alert work before the backup import writes restored keys. */
  beginRestore(): void {
    this.generation += 1;
    this.clearTransient();
  }

  private async loadVapid(): Promise<void> {
    let vapid = await this.storage.get<Vapid>("vapid");
    if (!vapid) {
      vapid = webpush.generateVAPIDKeys();
      await this.storage.set("vapid", vapid);
    }
    this.vapid = vapid;
    webpush.setVapidDetails("mailto:noreply@paseo-agent-hub.invalid", vapid.publicKey, vapid.privateKey);
  }

  async start(manager: HostManager): Promise<void> {
    this.stopped = false;
    await this.reload();
    for (const agent of manager.agents()) this.last.set(`${agent.hostId}:${agent.id}`, attentionOf(agent));
    this.detach?.();
    const onAgent = (agent: AgentView) => this.observe(agent);
    const onAgents = ({ agents }: { agents: AgentView[] }) => agents.forEach((a) => this.observe(a));
    manager.on("agent", onAgent);
    manager.on("agents", onAgents);
    this.detach = () => {
      if (typeof manager.off === "function") {
        manager.off("agent", onAgent);
        manager.off("agents", onAgents);
      }
    };
  }

  /** Stops pending alert timers, detaches listeners and drains in-flight sends before storage closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.detach?.();
    this.detach = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.all([...this.inFlight]);
    await this.pushQueue;
  }

  /** Reloads VAPID keys and subscriptions and re-applies the keys to web-push (used after a restore). */
  async reload(): Promise<void> {
    this.generation += 1;
    await this.pushQueue;
    await this.loadVapid();
    this.subs = (await this.storage.get<Subscription[]>("push")) ?? [];
    this.clearTransient();
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    void task.then(
      () => this.inFlight.delete(task),
      () => this.inFlight.delete(task),
    );
    return task;
  }

  private queuePush<T>(fn: () => Promise<T>): Promise<T> {
    const operation = this.pushQueue.then(fn);
    this.pushQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  get publicKey(): string {
    return this.vapid.publicKey;
  }

  subscribe(sub: webpush.PushSubscription, label?: string): Promise<void> {
    return this.gate.run(() =>
      this.queuePush(async () => {
        const next = this.subs.filter((s) => s.endpoint !== sub.endpoint);
        next.push({ ...sub, createdAt: new Date().toISOString(), ...(label ? { label: label.slice(0, 80) } : {}) });
        await commitStorageWrite("push subscription write", () => this.storage.set("push", next), this.log);
        this.subs = next;
      }),
    );
  }

  unsubscribe(endpoint: string): Promise<void> {
    return this.gate.run(() =>
      this.queuePush(async () => {
        const next = this.subs.filter((s) => s.endpoint !== endpoint);
        await commitStorageWrite("push subscription write", () => this.storage.set("push", next), this.log);
        this.subs = next;
      }),
    );
  }

  has(endpoint: string): boolean {
    return this.subs.some((s) => s.endpoint === endpoint);
  }

  private observe(agent: AgentView): void {
    if (this.stopped) return;
    const key = `${agent.hostId}:${agent.id}`;
    const now = attentionOf(agent);
    if (!this.last.has(key)) {
      this.last.set(key, now);
      return;
    }
    const before = this.last.get(key);
    this.last.set(key, now);
    if (!now || now === before || agent.archivedAt) return;
    // Agents flicker through states; wait briefly and send only if it still needs attention.
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        if (this.stopped || this.last.get(key) !== now || !this.allow(KIND_OF[now] ?? "finished")) return;
        void this.send({
          title: `${now} · ${agent.title || "(제목 없음)"}`,
          // A question: what it asks, not the last reply.
          body: [this.hostLabel(agent.hostId), questionText((agent.pendingPermissions as unknown[])[0]) ?? agent.preview?.text].filter(Boolean).join(" · ").slice(0, 180),
          // A question opens with its choices in view (ask=<request id>).
          url: `./#/?open=${encodeURIComponent(agent.hostId)}/${encodeURIComponent(agent.id)}${now === "질문" ? `&ask=${encodeURIComponent(String((agent.pendingPermissions as Array<{ id?: unknown }>)[0]?.id ?? ""))}` : ""}`,
          tag: key,
        }).catch((error) => this.log("alert send failed", { error: error instanceof Error ? error.message : String(error) }));
      }, 3000),
    );
  }

  send(payload: { title: string; body: string; url: string; tag: string }): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    return this.track(this.deliver(payload));
  }

  private async deliver(payload: { title: string; body: string; url: string; tag: string }): Promise<number> {
    const generation = this.generation;
    const data = JSON.stringify(payload);
    let delivered = 0;
    const gone: string[] = [];
    await Promise.all(
      this.subs.map(async (sub) => {
        try {
          await webpush.sendNotification(sub, data, { TTL: 3600, urgency: "high" });
          delivered += 1;
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          if (status === 404 || status === 410) gone.push(sub.endpoint);
          else this.log("push failed", { status, error: (error as Error).message });
        }
      }),
    );
    if (gone.length) {
      const write = this.gate.runIfOpen(() =>
        this.queuePush(async () => {
          if (generation !== this.generation) return;
          const next = this.subs.filter((s) => !gone.includes(s.endpoint));
          await commitStorageWrite("push subscription cleanup write", () => this.storage.set("push", next), this.log);
          this.subs = next;
        }),
      );
      if (write) await write;
    }
    return delivered;
  }
}
