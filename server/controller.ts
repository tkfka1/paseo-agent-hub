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
import type { HostManager } from "./hosts.js";
import { quotaOf, type AgentView } from "./views.js";
import type { Storage } from "./storage.js";
import type { RecordStore } from "./records.js";

type Any = Record<string, any>;
export type Op =
  | { op: "status" }
  | { op: "read"; agent: string | number; limit?: number }
  | { op: "send"; agent: string | number; text: string; mode?: "queue" | "steer" | "interrupt" }
  | { op: "stop"; agent: string | number }
  | { op: "permission"; agent: string | number; allow: boolean };
export interface PendingAction {
  id: string;
  op: Op;
  /** In words, for the confirm button. */
  summary: string;
  at: string;
  /** The controller that asked, `${hostId}:${agentId}`; its result goes back there. */
  from: string;
}

export const RESULT_PREFIX = "[허브 결과]";
export const ALERT_PREFIX = "[허브 알림]";
/** Said with every alert, so any agent can act on it (it may never have been told the protocol). */
export const HUB_HINT = [
  "필요하면 짧게 정리하고 다음에 할 일을 제안해라. 다른 즐겨찾기 에이전트를 보거나 시키려면 답 끝에 ```hub 블록을 쓴다 (한 줄에 JSON 하나):",
  '{"op":"status"} 전체 현황 · {"op":"read","agent":1} #1 대화 · {"op":"send","agent":1,"text":"…"} #1에게 보내기',
  "보내기는 사용자가 화면에서 실행을 눌러야 간다. 사용자가 시키지 않은 send/stop/permission은 요청하지 마라.",
].join("\n");

/** Auto-allow: a write op that matches runs without the user's 실행. "*" matches anything. */
export interface ApprovalRule {
  id: string;
  op: "send" | "stop" | "permission" | "*";
  /** Target agent key `${hostId}:${agentId}` or "*". */
  agent: string;
  /** Controller key or "*". */
  from: string;
}
/** Per controller: which favorites it looks after (empty = all) and wiki documents it is given as context. */
export interface ControllerScope {
  agents: string[];
  wiki: string[];
}
export interface FavoritesConfig {
  /** Tell controllers when one of their favorites finishes, fails or asks for a permission. */
  notify: boolean;
  /** Which of those (all on unless turned off). */
  notifyKinds: { finished: boolean; error: boolean; permission: boolean };
  rules: ApprovalRule[];
  scopes: Record<string, ControllerScope>;
  /** Per favorite: which favorite hears about it, and about what. */
  routes: Route[];
}
/** 알릴 곳: when `from` finishes / fails / asks for a permission, `to` gets a [허브 알림]. */
export interface Route {
  from: string;
  to: string;
  kinds: { finished: boolean; error: boolean; permission: boolean };
}
export const DEFAULT_CONFIG: FavoritesConfig = { notify: true, notifyKinds: { finished: true, error: true, permission: true }, rules: [], scopes: {}, routes: [] };
const CONFIG_KEY = "favoritesConfig";
const STATE_KEY = "controllerState";
const LOG_MAX = 200;
/** Alerts collected for this long go out as one message. */
const ALERT_BATCH_MS = 5000;

export interface LogEntry {
  at: string;
  summary: string;
  result: string;
  from: string;
  /** How it ran: the user's 실행 or an auto-allow rule. */
  by?: "user" | "rule";
}

/** Does an approval rule allow this op from this controller on this agent? */
export function ruleAllows(rules: ApprovalRule[], op: string, agentKey: string, from: string): ApprovalRule | undefined {
  return rules.find((r) => (r.op === "*" || r.op === op) && (r.agent === "*" || r.agent === agentKey) && (r.from === "*" || r.from === from));
}

const MAX_AUTO_ROUNDS = 5;
const WRITE_OPS = new Set(["send", "stop", "permission"]);

/** Pulls the ops out of ```hub blocks (one JSON object per line; a JSON array also works). */
export function parseOps(text: string): { ops: Op[]; errors: string[] } {
  const ops: Op[] = [];
  const errors: string[] = [];
  for (const block of text.matchAll(/```hub[^\n]*\n([\s\S]*?)```/g)) {
    const body = block[1].trim();
    const lines = body.startsWith("[") ? [body] : body.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        for (const o of Array.isArray(parsed) ? parsed : [parsed]) {
          if (o && typeof o.op === "string" && ["status", "read", "send", "stop", "permission"].includes(o.op)) ops.push(o as Op);
          else errors.push(`알 수 없는 요청: ${line.slice(0, 80)}`);
        }
      } catch {
        errors.push(`JSON이 아님: ${line.slice(0, 80)}`);
      }
    }
  }
  return { ops: ops.slice(0, 20), errors };
}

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

  constructor(
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
    private readonly onChange: () => void,
    private readonly storage?: Storage,
    private readonly records?: RecordStore,
  ) {}

  /** Restores what was waiting and the log (they survive restarts and deploys) and the settings. */
  async load(): Promise<void> {
    if (!this.storage) return;
    const saved = await this.storage.get<{ pending?: PendingAction[]; log?: LogEntry[] }>(STATE_KEY);
    this.pending = saved?.pending ?? [];
    this.log = saved?.log ?? [];
    const cfg = await this.storage.get<Partial<FavoritesConfig>>(CONFIG_KEY);
    this.config = { ...structuredClone(DEFAULT_CONFIG), ...(cfg ?? {}) };
    this.config.notifyKinds = { ...DEFAULT_CONFIG.notifyKinds, ...(cfg?.notifyKinds ?? {}) };
    this.config.routes = cfg?.routes ?? [];
    delete (this.config as unknown as Record<string, unknown>).relays;
  }

  private saveState(): void {
    this.log = this.log.slice(-LOG_MAX);
    void this.storage?.set(STATE_KEY, { pending: this.pending, log: this.log }).catch(() => {});
  }
  private changed(): void {
    this.saveState();
    this.onChange();
  }

  getConfig(): FavoritesConfig {
    return structuredClone(this.config);
  }
  async setConfig(patch: Partial<FavoritesConfig>): Promise<FavoritesConfig> {
    this.config = { ...this.config, ...patch, notifyKinds: { ...this.config.notifyKinds, ...(patch.notifyKinds ?? {}) } };
    await this.storage?.set(CONFIG_KEY, this.config);
    this.onChange();
    return this.getConfig();
  }

  start(): void {
    this.manager.on("agent", (view: AgentView) => {
      const key = `${view.hostId}:${view.id}`;
      const before = this.last.get(key);
      this.last.set(key, view.status);
      const permsBefore = this.lastPerms.get(key) ?? 0;
      this.lastPerms.set(key, view.pendingPermissions.length);
      const { favorites } = this.boards.get();
      const finished = before === "running" && view.status !== "running";
      // Agents the hub talks to (chat tabs, alert receivers) may answer with ```hub blocks.
      if (finished && this.hubAgents().has(key)) void this.process(key);
      if (!favorites.includes(key) || before === undefined) return;
      const failed = view.status === "error" || (view.requiresAttention && view.attentionReason === "error");
      const quota = finished ? (view.quota ?? quotaOf(view.preview?.role === "assistant" ? view.preview.text : "", view.preview?.at ?? null)) : null;
      if (!this.config.notify) return;
      const name = this.label(view);
      if (view.pendingPermissions.length > permsBefore) {
        this.queueAlert(view, "permission", `${name} 권한 요청: ${this.permNames(view)}`);
      } else if (finished && quota) {
        this.queueAlert(view, "error", `${name} 한도 소진: ${quota.message}${quota.resetsAt ? ` (초기화 ${new Date(quota.resetsAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })})` : ""}. 이 에이전트에 다시 보내도 같은 답만 온다. 다른 계정이나 제공자로 옮길지 사용자에게 물어라.`);
      } else if (finished && failed) {
        this.queueAlert(view, "error", `${name} 오류로 멈춤${view.lastError ? `: ${clip(view.lastError, 200)}` : ""}`);
      } else if (finished && this.routesFrom(key).some((r) => r.kinds.finished))
        // The preview can lag behind the turn that just ended; read the reply itself.
        void this.lastExchange(view.hostId, view.id)
          .then((x) => x.reply.trim())
          .catch(() => view.preview?.text ?? "")
          .then((reply) => this.queueAlert(view, "finished", `${name} 작업 끝남${reply ? `. 마지막 답: ${clip(reply.replace(/\s+/g, " "), 300)}` : ""}`));
    });
  }

  state(): { pending: PendingAction[]; log: LogEntry[]; config: FavoritesConfig } {
    return { pending: this.pending, log: this.log.slice(-LOG_MAX), config: this.config };
  }

  private label(a: AgentView): string {
    const i = this.boards.get().favorites.indexOf(`${a.hostId}:${a.id}`);
    return `#${i >= 0 ? i + 1 : "?"} ${a.title ?? a.id.slice(0, 8)}`;
  }
  private permNames(a: AgentView): string {
    return (a.pendingPermissions as Any[]).map((p) => p.name ?? p.title ?? p.kind).filter(Boolean).join(", ") || "요청";
  }

  private routesFrom(agentKey: string): Route[] {
    return (this.config.routes ?? []).filter((r) => r.from === agentKey && r.to !== agentKey);
  }
  /** Every agent the hub sends notes to: chat tabs and alert receivers. */
  private hubAgents(): Set<string> {
    return new Set([...this.boards.get().controllers, ...(this.config.routes ?? []).map((r) => r.to)]);
  }

  private queueAlert(view: AgentView, kind: keyof Route["kinds"], line: string): void {
    for (const c of new Set(this.routesFrom(`${view.hostId}:${view.id}`).filter((r) => r.kinds[kind]).map((r) => r.to))) {
      const entry = this.alerts.get(c) ?? { lines: [], timer: setTimeout(() => void this.flushAlerts(c), ALERT_BATCH_MS) };
      entry.lines.push(line);
      this.alerts.set(c, entry);
    }
  }
  private async flushAlerts(controllerKey: string): Promise<void> {
    const entry = this.alerts.get(controllerKey);
    this.alerts.delete(controllerKey);
    if (!entry?.lines.length) return;
    const ref = this.controllerRef(controllerKey);
    if (!ref) return;
    const text = `${ALERT_PREFIX}\n${entry.lines.join("\n")}\n\n${HUB_HINT}`;
    await this.manager.connection(ref.hostId).send(ref.agentId, text, { activeTurnBehavior: "queue" }).catch(() => {});
  }

  /** A hub note to every saved controller (usage warnings and the like). */
  async tellControllers(text: string): Promise<void> {
    for (const key of this.boards.get().controllers) {
      const ref = this.controllerRef(key);
      if (ref) await this.manager.connection(ref.hostId).send(ref.agentId, `${ALERT_PREFIX}\n${text}`, { activeTurnBehavior: "queue" }).catch(() => {});
    }
  }

  /** The agent's reply since its last user message (streamed chunks joined), and that message. */
  private async lastExchange(hostId: string, agentId: string): Promise<{ reply: string; userText: string; sig: string }> {
    const page: Any = await this.manager.connection(hostId).api!.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 80, projection: "projected" } as any);
    const entries: Any[] = page.entries ?? [];
    let i = entries.length - 1;
    const parts: string[] = [];
    while (i >= 0 && entries[i].item?.type !== "user_message") {
      if (entries[i].item?.type === "assistant_message") parts.unshift(String(entries[i].item.text ?? ""));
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
        const perms = (a.pendingPermissions as Any[]).map((p) => p.name ?? p.title ?? p.kind).filter(Boolean);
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

  private async run(op: Op, from?: string): Promise<string> {
    if (op.op === "status") return this.brief(from ?? null);
    const a = this.resolve(op.agent, from);
    const conn = this.manager.connection(a.hostId);
    if (op.op === "read") {
      const limit = Math.max(1, Math.min(30, Number(op.limit) || 10));
      const page: Any = await conn.api!.agents.ref(a.id).timeline.refetch({ direction: "tail", limit: limit * 6, projection: "projected" } as any);
      const lines: string[] = [];
      for (const e of (page.entries ?? []) as Any[]) {
        const it = e.item ?? {};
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
    const req = (a.pendingPermissions as Any[])[0];
    if (!req) return "대기 중인 권한 요청이 없습니다";
    await conn.api!.agents.ref(a.id).respondToPermission({ requestId: req.id, response: { behavior: op.allow ? "allow" : "deny" } } as any);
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
    const ref = this.controllerRef(key);
    if (!ref || this.busy.has(key)) return;
    this.busy.add(key);
    try {
      const { reply, userText, sig } = await this.lastExchange(ref.hostId, ref.agentId);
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
              result = await this.run(op, key);
            } catch (e) {
              result = `실패: ${(e as Error).message}`;
            }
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
        }
      }
      // Reads, errors and auto-allowed writes go back right away; other writes wait for the user's decision.
      const ranNow = results.some((r) => r.endsWith("(자동 허용 규칙)"));
      if (ops.some((o) => !WRITE_OPS.has(o.op)) || errors.length || ranNow) await this.report(key, results);
      this.changed();
    } finally {
      this.busy.delete(key);
    }
  }

  /** The user's 실행 / 취소 on a pending action. */
  async decide(id: string, run: boolean): Promise<string> {
    const at = this.pending.findIndex((p) => p.id === id);
    if (at < 0) throw Object.assign(new Error("이미 처리된 요청입니다"), { statusCode: 404 });
    const [action] = this.pending.splice(at, 1);
    let result: string;
    if (!run) result = "사용자가 취소함";
    else
      try {
        result = await this.run(action.op, action.from);
      } catch (e) {
        result = `실패: ${(e as Error).message}`;
      }
    this.log.push({ at: new Date().toISOString(), summary: action.summary, result, from: action.from, by: "user" });
    this.changed();
    // Report once that controller's last pending decision is made, so it hears everything together.
    if (!this.pending.some((p) => p.from === action.from)) {
      const done = this.log.slice(-10).filter((l) => l.from === action.from && Date.parse(l.at) >= Date.parse(action.at));
      await this.report(action.from, done.map((l) => `${l.summary} → ${l.result}`)).catch(() => {});
    }
    return result;
  }

  /** "모두 실행": runs every waiting request (of one controller, or all), in order. */
  async decideAll(run: boolean, from?: string): Promise<number> {
    const ids = this.pending.filter((p) => !from || p.from === from).map((p) => p.id);
    for (const id of ids) await this.decide(id, run).catch(() => "");
    return ids.length;
  }

  /** Drops what one controller (or, without a key, every controller) had waiting. */
  reset(key?: string): void {
    this.pending = key ? this.pending.filter((p) => p.from !== key) : [];
    for (const map of [this.handled, this.autoRounds]) key ? map.delete(key) : map.clear();
    this.changed();
  }
}
