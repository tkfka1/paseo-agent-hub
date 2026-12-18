/**
 * The favorites' controller, run by the hub on top of any Paseo agent (Kiro, Claude, …) without an
 * LLM API and without linking hosts to each other.
 *
 * The controller agent asks for things by ending a reply with ```hub blocks, one JSON op per line:
 *   {"op":"status"}                                  every favorite, on every host
 *   {"op":"read","agent":1,"limit":10}               recent conversation of favorite #1
 *   {"op":"send","agent":1,"text":"…","mode":"queue"} message it (queue | steer | interrupt)
 *   {"op":"stop","agent":1}                          stop its turn
 *   {"op":"permission","agent":1,"allow":true}       answer its first pending permission
 * When the controller's turn ends the hub runs the reads right away and sends the results back as
 * a message; anything that acts on another agent waits until the user presses 실행 on the
 * favorites page. Automatic read rounds stop after a few, so two agents cannot loop forever.
 */
import { randomUUID } from "node:crypto";
import type { BoardStore } from "./boards.js";
import { tailOf } from "./hostOps.js";
import type { HostManager } from "./hostManager.js";
import { questionText, quotaOf, type AgentView } from "./views.js";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";
import type { RecordStore } from "./records.js";
import { recordAudit, type AuditLog } from "./audit.js";
import { formatError } from "./autoapprove.js";

/** The fields of a pending permission the controller reads. */
type PermissionLike = { id: string; kind?: string; name?: string; title?: string };

import { DEFAULT_CONFIG, HUB_HINT, ALERT_PREFIX, RESULT_PREFIX, parseOps, ruleAllows, type FavoritesConfig, type LogEntry, type Op, type PendingAction, type Route } from "./controllerOps.js";
export { ALERT_PREFIX, RESULT_PREFIX, HUB_HINT, DEFAULT_CONFIG, parseOps, ruleAllows } from "./controllerOps.js";
export type { ApprovalRule, ControllerScope, FavoritesConfig, LogEntry, Op, PendingAction, Route } from "./controllerOps.js";
const CONFIG_KEY = "favoritesConfig";
const STATE_KEY = "controllerState";
const LOG_MAX = 200;
/** Alerts collected for this long go out as one message. */
const ALERT_BATCH_MS = 5000;
const MAX_AUTO_ROUNDS = 5;
const WRITE_OPS = new Set(["send", "stop", "permission"]);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export class FavoritesController {
  private pending: PendingAction[] = [];
  private log: LogEntry[] = [];
  private config: FavoritesConfig = structuredClone(DEFAULT_CONFIG);
  /** Alerts waiting to be sent, per controller. */
  private alerts = new Map<string, { lines: string[]; timer: NodeJS.Timeout }>();
  private lastPerms = new Map<string, number>();
  /** Per controller: signature of the last reply already handled, automatic rounds in a row, whether one is being read. */
  private handled = new Map<string, string>();
  private autoRounds = new Map<string, number>();
  private busy = new Set<string>();
  private last = new Map<string, string>();
  private detach: (() => void) | null = null;
  private stopped = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  /** Bumped on reload so in-flight controller work does not mutate restored state. */
  private generation = 0;
  private configQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
    private readonly onChange: () => void,
    private readonly storage?: Storage,
    private readonly records?: RecordStore,
    gateOrAudit: RestoreGate | AuditLog = new RestoreGate(),
    private readonly warn?: (msg: string, extra?: object) => void,
    audit?: AuditLog,
  ) {
    // Backwards-compatible with both constructor contracts: callers may pass the shared restore
    // gate in the 6th position (hub wiring/restore tests) or an audit log there (audit tests).
    if (gateOrAudit instanceof RestoreGate) {
      this.gate = gateOrAudit;
      this.audit = audit;
    } else {
      this.gate = new RestoreGate();
      this.audit = gateOrAudit;
    }
  }

  private readonly gate: RestoreGate;
  private readonly audit?: AuditLog;

  private warnSafe(msg: string, extra?: object): void {
    try {
      if (this.warn) this.warn(msg, extra);
      else console.warn(`[controller] ${msg}`, extra);
    } catch (error) {
      try {
        console.error(`[controller] ${msg}`, extra, `(warning handler failed: ${formatError(error)})`);
      } catch {
        // Reporting failed; avoid throwing from an event/cleanup path.
      }
    }
  }

  private clearTransient(): void {
    for (const entry of this.alerts.values()) clearTimeout(entry.timer);
    this.alerts.clear();
    this.lastPerms.clear();
    this.handled.clear();
    this.autoRounds.clear();
    this.busy.clear();
    this.last.clear();
  }

  /** Invalidates in-flight controller work before the backup import writes restored state. */
  beginRestore(): void {
    this.generation += 1;
    this.clearTransient();
  }

  private async readState(): Promise<void> {
    if (!this.storage) return;
    const saved = await this.storage.get<{ pending?: PendingAction[]; log?: LogEntry[] }>(STATE_KEY);
    const cfg = await this.storage.get<Partial<FavoritesConfig>>(CONFIG_KEY);
    const pending = saved?.pending ?? [];
    const log = saved?.log ?? [];
    const config = { ...structuredClone(DEFAULT_CONFIG), ...(cfg ?? {}) };
    config.routes = cfg?.routes ?? [];
    // Fields of earlier versions.
    for (const old of ["relays", "notifyKinds"]) delete (config as unknown as Record<string, unknown>)[old];
    this.pending = pending;
    this.log = log;
    this.config = config;
  }

  /** Restores what was waiting and the log (they survive restarts and deploys) and the settings. */
  async load(): Promise<void> {
    await this.configQueue;
    await this.readState();
  }

  /** Re-reads restored state, clears stale transient work, and tells browsers (used after a restore). */
  async reload(): Promise<void> {
    this.generation += 1;
    this.clearTransient();
    await this.configQueue;
    await this.readState();
    this.onChange();
  }

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    void task.then(
      () => this.inFlight.delete(task),
      () => this.inFlight.delete(task),
    );
    return task;
  }

  private saveState(): void {
    this.log = this.log.slice(-LOG_MAX);
    if (!this.storage || this.stopped) return;
    const generation = this.generation;
    const snapshot = { pending: this.pending, log: this.log };
    const write = this.gate.runIfOpen(async () => {
      if (this.stopped || generation !== this.generation) return;
      await this.storage!.set(STATE_KEY, snapshot);
    });
    if (write) this.track(write);
  }
  private changed(): void {
    this.saveState();
    this.onChange();
  }

  getConfig(): FavoritesConfig {
    return structuredClone(this.config);
  }
  setConfig(patch: Partial<FavoritesConfig>): Promise<FavoritesConfig> {
    return this.gate.run(() => {
      const operation = this.configQueue.then(async () => {
        const next = { ...this.config, ...patch };
        if (this.storage) await commitStorageWrite("controller config write", () => this.storage!.set(CONFIG_KEY, next), this.warn);
        this.config = next;
        this.onChange();
        return this.getConfig();
      });
      this.configQueue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
  }

  start(): void {
    this.stopped = false;
    this.detach?.();
    const onAgent = (view: AgentView) => {
      if (this.stopped) return;
      const key = `${view.hostId}:${view.id}`;
      const before = this.last.get(key);
      this.last.set(key, view.status);
      const permsBefore = this.lastPerms.get(key) ?? 0;
      this.lastPerms.set(key, view.pendingPermissions.length);
      const { favorites } = this.boards.get();
      const finished = before === "running" && view.status !== "running";
      // Agents the hub talks to (chat tabs, alert receivers) may answer with ```hub blocks.
      if (finished && this.hubAgents().has(key)) {
        void this.process(key).catch((error) => this.warnSafe("controller process failed", { key, error: formatError(error) }));
      }
      if (!favorites.includes(key) || before === undefined) return;
      const failed = view.status === "error" || (view.requiresAttention && view.attentionReason === "error");
      const quota = finished ? (view.quota ?? quotaOf(view.preview?.role === "assistant" ? view.preview.text : "", view.preview?.at ?? null)) : null;
      if (!this.config.notify) return;
      const name = this.label(view);
      if (view.pendingPermissions.length > permsBefore) {
        const q = questionText(view.pendingPermissions[0]);
        this.queueAlert(view, "permission", q ? `${name} 질문: ${q} (사용자가 그 에이전트 화면에서 답해야 한다)` : `${name} 권한 요청: ${this.permNames(view)}`);
      } else if (finished && quota) {
        this.queueAlert(view, "error", `${name} 한도 소진: ${quota.message}${quota.resetsAt ? ` (초기화 ${new Date(quota.resetsAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })})` : ""}. 이 에이전트에 다시 보내도 같은 답만 온다. 다른 계정이나 제공자로 옮길지 사용자에게 물어라.`);
      } else if (finished && failed) {
        this.queueAlert(view, "error", `${name} 오류로 멈춤${view.lastError ? `: ${clip(view.lastError, 200)}` : ""}`);
      } else if (finished && this.routesFrom(key).some((r) => r.kinds.finished))
        // The preview can lag behind the turn that just ended; read the reply itself.
        void this.lastExchange(view.hostId, view.id)
          .then((x) => x.reply.trim())
          .catch(() => view.preview?.text ?? "")
          .then((reply) => {
            if (!this.stopped) this.queueAlert(view, "finished", `${name} 작업 끝남${reply ? `. 마지막 답: ${clip(reply.replace(/\s+/g, " "), 300)}` : ""}`);
          });
    };
    this.manager.on("agent", onAgent);
    this.detach = () => {
      if (typeof this.manager.off === "function") this.manager.off("agent", onAgent);
    };
  }

  /** Stops listening/starting work, cancels alert timers and drains in-flight work before storage closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.detach?.();
    this.detach = null;
    for (const entry of this.alerts.values()) clearTimeout(entry.timer);
    this.alerts.clear();
    await Promise.all([...this.inFlight]);
    await this.configQueue;
  }

  state(): { pending: PendingAction[]; log: LogEntry[]; config: FavoritesConfig } {
    return { pending: this.pending, log: this.log.slice(-LOG_MAX), config: this.config };
  }

  private label(a: AgentView): string {
    const i = this.boards.get().favorites.indexOf(`${a.hostId}:${a.id}`);
    return `#${i >= 0 ? i + 1 : "?"} ${a.title ?? a.id.slice(0, 8)}`;
  }
  private permNames(a: AgentView): string {
    return (a.pendingPermissions as PermissionLike[]).map((p) => p.name ?? p.title ?? p.kind).filter(Boolean).join(", ") || "요청";
  }

  private routesFrom(agentKey: string): Route[] {
    return (this.config.routes ?? []).filter((r) => r.from === agentKey && r.to !== agentKey);
  }
  /** Every agent the hub sends notes to: chat tabs and alert receivers. */
  private hubAgents(): Set<string> {
    return new Set([...this.boards.get().controllers, ...(this.config.routes ?? []).map((r) => r.to)]);
  }

  private queueAlert(view: AgentView, kind: keyof Route["kinds"], line: string): void {
    if (this.stopped) return;
    for (const c of new Set(this.routesFrom(`${view.hostId}:${view.id}`).filter((r) => r.kinds[kind]).map((r) => r.to))) {
      const entry = this.alerts.get(c) ?? {
        lines: [],
        timer: setTimeout(() => {
          this.track(this.flushAlerts(c).catch((error) => this.warnSafe("controller alert failed", { controller: c, error: formatError(error) })));
        }, ALERT_BATCH_MS),
      };
      entry.lines.push(line);
      this.alerts.set(c, entry);
    }
  }
  private async flushAlerts(controllerKey: string): Promise<void> {
    const entry = this.alerts.get(controllerKey);
    this.alerts.delete(controllerKey);
    if (this.stopped || !entry?.lines.length) return;
    try {
      const ref = this.controllerRef(controllerKey);
      if (!ref) return;
      const text = `${ALERT_PREFIX}\n${entry.lines.join("\n")}\n\n${HUB_HINT}`;
      await this.manager.connection(ref.hostId).send(ref.agentId, text, { activeTurnBehavior: "queue" });
    } catch (error) {
      // The host or controller may have been removed while the alert batch was waiting.
      this.warnSafe("controller alert failed", { controller: controllerKey, error: formatError(error) });
    }
  }

  /** The agent's reply since its last user message (streamed chunks joined), and that message. */
  private async lastExchange(hostId: string, agentId: string): Promise<{ reply: string; userText: string; sig: string }> {
    const entries = (await tailOf(this.manager.connection(hostId).api!, agentId, 80)).entries ?? [];
    let i = entries.length - 1;
    const parts: string[] = [];
    while (i >= 0 && entries[i].item?.type !== "user_message") {
      if (entries[i].item?.type === "assistant_message") parts.unshift(String(entries[i].item?.text ?? ""));
      i--;
    }
    const reply = parts.join("");
    return { reply, userText: String(entries[i]?.item?.text ?? ""), sig: `${entries[entries.length - 1]?.timestamp ?? ""}|${reply.length}` };
  }


  private controllerRef(key: string | null = this.boards.get().controller): { hostId: string; agentId: string } | null {
    if (!key) return null;
    const i = key.indexOf(":");
    return { hostId: key.slice(0, i), agentId: key.slice(i + 1) };
  }

  /** The favorites in order, as live agents. */
  private favorites(): AgentView[] {
    const all = this.manager.agents();
    return this.boards
      .get()
      .favorites.map((k) => all.find((a) => `${a.hostId}:${a.id}` === k))
      .filter((a): a is AgentView => !!a && !a.archivedAt);
  }

  /** `1` (position in the list), or an agent id or its first characters. */
  private resolve(ref: string | number, _from?: string): AgentView {
    const list = this.favorites();
    const s = String(ref).replace(/^#/, "").trim();
    const byIndex = /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= list.length ? list[Number(s) - 1] : undefined;
    const found = byIndex ?? list.find((a) => a.id === s || (s.length >= 6 && a.id.startsWith(s)));
    if (!found) throw new Error(`즐겨찾기에 없는 에이전트: ${s}`);
    return found;
  }

  /** The current list, numbered, as a controller is told about it (its scope only), plus its memos and wiki context. */
  brief(from: string | null = this.boards.get().controller): string {
    const hosts = new Map(this.manager.hosts().map((h) => [h.id, h.label]));
    const all = this.favorites();
    const notes = this.boards.get().notes;
    const list = all;
    if (!list.length) return "(즐겨찾기한 에이전트가 없습니다)";
    const lines = list
      .map((a) => {
        const i = all.indexOf(a);
        const memo = notes[`${a.hostId}:${a.id}`];
        const perms = (a.pendingPermissions as PermissionLike[]).map((p) => p.name ?? p.title ?? p.kind).filter(Boolean);
        const state = a.status === "running" ? "실행 중" : a.backgroundRunning > 0 ? `백그라운드 ${a.backgroundRunning}` : a.requiresAttention ? `확인 필요(${a.attentionReason ?? "?"})` : a.status;
        const extra = [perms.length ? `권한 요청: ${perms.join(", ")}` : "", a.preview ? `마지막: ${clip(a.preview.text, 140)}` : "", memo ? `메모: ${clip(memo, 200)}` : ""].filter(Boolean).join(" | ");
        return `#${i + 1} ${a.title ?? "(제목 없음)"} — ${hosts.get(a.hostId) ?? a.hostId} · ${a.provider}${a.model ? `/${a.model}` : ""} · ${state} · id ${a.id}${extra ? `\n   ${extra}` : ""}`;
      })
      .join("\n");
    return lines + this.wikiContext(from);
  }

  /** The wiki documents chosen as this controller's context, clipped. */
  private wikiContext(from: string | null): string {
    const slugs = from ? (this.config.scopes[from]?.wiki ?? []) : [];
    if (!slugs.length || !this.records) return "";
    const docs = this.records.list("wiki").filter((d) => slugs.includes(d.slug));
    if (!docs.length) return "";
    return `\n\n[참고 문서]\n${docs.map((d) => `## ${d.title}\n${clip(d.content, 4000)}`).join("\n\n")}`;
  }

  private describe(op: Op, from?: string): string {
    if (op.op === "status") return "즐겨찾기 현황";
    const a = this.resolve(op.agent, from);
    const name = `#${this.favorites().indexOf(a) + 1} ${a.title ?? a.id.slice(0, 8)}`;
    if (op.op === "read") return `${name} 대화 보기`;
    if (op.op === "send") return `${name}에게 보내기 (${op.mode === "steer" ? "지금 끼어들기" : op.mode === "interrupt" ? "멈추고 보내기" : "끝나면 보내기"}): ${clip(op.text ?? "", 160)}`;
    if (op.op === "stop") return `${name} 멈추기`;
    return `${name} 권한 요청 ${op.allow ? "허용" : "거절"}`;
  }

  private async run(op: Op, from?: string, context?: { actor?: string; ip?: string; source?: "user" | "controller-rule" | "controller" }): Promise<string> {
    if (op.op === "status") return this.brief(from ?? null);
    const a = this.resolve(op.agent, from);
    const conn = this.manager.connection(a.hostId);
    if (op.op === "read") {
      const limit = Math.max(1, Math.min(30, Number(op.limit) || 10));
      const page = await tailOf(conn.api!, a.id, limit * 6);
      const lines: string[] = [];
      for (const e of page.entries ?? []) {
        const it: { type?: string; text?: string; name?: string } = e.item ?? {};
        if (it.type === "user_message" && it.text) lines.push(`사용자: ${clip(String(it.text), 500)}`);
        else if (it.type === "assistant_message" && it.text) lines.push(`에이전트: ${clip(String(it.text), 800)}`);
        else if (it.type === "tool_call") lines.push(`(도구 ${it.name ?? ""})`);
      }
      // Streamed chunks arrive as separate entries; keep the end of the conversation.
      return lines.slice(-limit * 3).join("\n") || "(대화 없음)";
    }
    if (op.op === "send") {
      if (!op.text?.trim()) throw new Error("보낼 내용이 없습니다");
      await conn.send(a.id, op.text, { activeTurnBehavior: op.mode === "steer" || op.mode === "interrupt" ? op.mode : "queue" });
      return "보냄";
    }
    if (op.op === "stop") {
      await this.manager.controlAgent(a.hostId, a.id, { stop: true });
      return "멈춤";
    }
    const req = (a.pendingPermissions as PermissionLike[])[0];
    if (!req) return "대기 중인 권한 요청이 없습니다";
    if (req.kind === "question") return "질문은 허용·거절할 수 없습니다. 사용자가 그 에이전트 화면에서 답해야 합니다";
    const behavior = op.allow ? "allow" : "deny";
    await conn.api!.agents.ref(a.id).respondToPermission({ requestId: req.id, response: { behavior } } as any);
    recordAudit(this.audit, {
      action: "permission.responded",
      actor: context?.actor ?? "controller",
      ...(context?.ip ? { ip: context.ip } : {}),
      detail: { hostId: a.hostId, agentId: a.id, requestId: req.id, behavior, source: context?.source ?? "controller" },
    });
    return op.allow ? "허용함" : "거절함";
  }

  /** Tells the controller what happened, as a message from the hub. */
  private async report(key: string, lines: string[]): Promise<void> {
    const ref = this.controllerRef(key);
    if (!ref || !lines.length) return;
    await this.manager.connection(ref.hostId).send(ref.agentId, `${RESULT_PREFIX}\n${lines.join("\n\n")}`, { activeTurnBehavior: "queue" });
  }

  /** Reads the controller's last reply and acts on its hub blocks. */
  async process(key: string): Promise<void> {
    if (this.stopped) return;
    // Captured before waiting on the gate: a call queued behind a restore is stale and must not
    // act on the restored controller state using its pre-restore key/reply.
    const requestedGeneration = this.generation;
    return this.track(this.gate.run(async () => {
      if (this.stopped || requestedGeneration !== this.generation) return;
      const hubAgents = this.hubAgents();
      if (hubAgents.size > 0 && !hubAgents.has(key)) return;
      const ref = this.controllerRef(key);
      if (!ref || this.busy.has(key)) return;
      const generation = this.generation;
      this.busy.add(key);
      try {
        const { reply, userText, sig } = await this.lastExchange(ref.hostId, ref.agentId);
        if (this.stopped || generation !== this.generation) return;
        if (!reply || sig === this.handled.get(key)) return;
        this.handled.set(key, sig);
        // Turns the hub started (results, alerts) count toward the automatic-round cap.
        const fromHub = userText.startsWith(RESULT_PREFIX) || userText.startsWith(ALERT_PREFIX);
        const rounds = fromHub ? (this.autoRounds.get(key) ?? 0) + 1 : 0;
        this.autoRounds.set(key, rounds);
        const { ops, errors } = parseOps(reply);
        if (!ops.length && !errors.length) return;
        const results: string[] = errors.map((e) => `오류: ${e}`);
        for (const op of ops) {
          let summary: string;
          try {
            summary = this.describe(op, key);
          } catch (e) {
            results.push(`오류: ${(e as Error).message}`);
            continue;
          }
          if (WRITE_OPS.has(op.op)) {
            const target = "agent" in op ? this.resolve(op.agent, key) : null;
            // An auto-allow rule runs it now, unless the hub is already deep in an automatic chain.
            if (target && rounds < MAX_AUTO_ROUNDS && ruleAllows(this.config.rules, op.op, `${target.hostId}:${target.id}`, key)) {
              let result: string;
              try {
                result = await this.run(op, key, { actor: "controller", source: "controller-rule" });
              } catch (e) {
                result = `실패: ${(e as Error).message}`;
              }
              if (this.stopped || generation !== this.generation) return;
              this.log.push({ at: new Date().toISOString(), summary, result, from: key, by: "rule" });
              results.push(`${summary} → ${result} (자동 허용 규칙)`);
            } else {
              this.pending.push({ id: randomUUID().slice(0, 8), op, summary, at: new Date().toISOString(), from: key });
              results.push(`${summary} → 사용자 확인을 기다립니다`);
            }
          } else if (rounds >= MAX_AUTO_ROUNDS) {
            results.push(`${summary} → 자동 조회가 너무 많아 멈췄습니다. 사용자 메시지를 기다리세요.`);
          } else {
            try {
              results.push(`${summary}:\n${await this.run(op, key)}`);
            } catch (e) {
              results.push(`${summary} → 실패: ${(e as Error).message}`);
            }
            if (this.stopped || generation !== this.generation) return;
          }
        }
        if (this.stopped || generation !== this.generation) return;
        // Reads, errors and auto-allowed writes go back right away; other writes wait for the user's decision.
        const ranNow = results.some((r) => r.endsWith("(자동 허용 규칙)"));
        if (ops.some((o) => !WRITE_OPS.has(o.op)) || errors.length || ranNow) {
          await this.report(key, results).catch((error) => this.warnSafe("controller report failed", { key, error: formatError(error) }));
        }
        if (this.stopped || generation !== this.generation) return;
        this.changed();
      } finally {
        // Only clear our own busy mark: a restore may have bumped the generation and a newer call may own it.
        if (generation === this.generation) this.busy.delete(key);
      }
    }));
  }

  /** The user's 실행 / 취소 on a pending action. */
  async decide(id: string, run: boolean, meta?: { actor?: string; ip?: string }): Promise<string> {
    if (this.stopped) throw Object.assign(new Error("종료 중입니다"), { statusCode: 503 });
    return this.track(this.gate.run(async () => {
      if (this.stopped) throw Object.assign(new Error("종료 중입니다"), { statusCode: 503 });
      const generation = this.generation;
      const at = this.pending.findIndex((p) => p.id === id);
      if (at < 0) throw Object.assign(new Error("이미 처리된 요청입니다"), { statusCode: 404 });
      const [action] = this.pending.splice(at, 1);
      let result: string;
      if (!run) result = "사용자가 취소함";
      else
        try {
          result = await this.run(action.op, action.from, { actor: meta?.actor ?? "controller", ...(meta?.ip ? { ip: meta.ip } : {}), source: "user" });
        } catch (e) {
          result = `실패: ${(e as Error).message}`;
        }
      if (this.stopped || generation !== this.generation) return result;
      this.log.push({ at: new Date().toISOString(), summary: action.summary, result, from: action.from, by: "user" });
      this.changed();
      // Report once that controller's last pending decision is made, so it hears everything together.
      if (!this.stopped && !this.pending.some((p) => p.from === action.from)) {
        const done = this.log.slice(-10).filter((l) => l.from === action.from && Date.parse(l.at) >= Date.parse(action.at));
        await this.report(action.from, done.map((l) => `${l.summary} → ${l.result}`)).catch(() => {});
      }
      return result;
    }));
  }

  /** "모두 실행": runs every waiting request (of one controller, or all), in order. */
  async decideAll(run: boolean, from?: string, meta?: { actor?: string; ip?: string }): Promise<number> {
    if (this.stopped) return 0;
    return this.track(this.gate.run(async () => {
      if (this.stopped) return 0;
      const ids = this.pending.filter((p) => !from || p.from === from).map((p) => p.id);
      for (const id of ids) await this.decide(id, run, meta).catch(() => "");
      return ids.length;
    }));
  }

  /** Drops what one controller (or, without a key, every controller) had waiting. */
  reset(key?: string): void {
    this.pending = key ? this.pending.filter((p) => p.from !== key) : [];
    for (const map of [this.handled, this.autoRounds]) key ? map.delete(key) : map.clear();
    this.changed();
  }
}
