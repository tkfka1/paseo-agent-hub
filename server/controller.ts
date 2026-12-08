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
import type { AgentView } from "./views.js";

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
  private log: Array<{ at: string; summary: string; result: string; from: string }> = [];
  /** Per controller: signature of the last reply already handled, automatic rounds in a row, whether one is being read. */
  private handled = new Map<string, string>();
  private autoRounds = new Map<string, number>();
  private busy = new Set<string>();
  private last = new Map<string, string>();

  constructor(
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
    private readonly onChange: () => void,
  ) {}

  start(): void {
    this.manager.on("agent", (view: AgentView) => {
      const key = `${view.hostId}:${view.id}`;
      const before = this.last.get(key);
      this.last.set(key, view.status);
      if (!this.boards.get().controllers.includes(key)) return;
      if (before === "running" && view.status !== "running") void this.process(key);
    });
  }

  state(): { pending: PendingAction[]; log: FavoritesController["log"] } {
    return { pending: this.pending, log: this.log.slice(-20) };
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
  private resolve(ref: string | number): AgentView {
    const list = this.favorites();
    const s = String(ref).replace(/^#/, "").trim();
    const byIndex = /^\d+$/.test(s) && Number(s) >= 1 && Number(s) <= list.length ? list[Number(s) - 1] : undefined;
    const found = byIndex ?? list.find((a) => a.id === s || (s.length >= 6 && a.id.startsWith(s)));
    if (!found) throw new Error(`즐겨찾기에 없는 에이전트: ${s}`);
    return found;
  }

  /** The current list, numbered, as the controller is told about it. */
  brief(): string {
    const hosts = new Map(this.manager.hosts().map((h) => [h.id, h.label]));
    const list = this.favorites();
    if (!list.length) return "(즐겨찾기한 에이전트가 없습니다)";
    return list
      .map((a, i) => {
        const perms = (a.pendingPermissions as Any[]).map((p) => p.name ?? p.title ?? p.kind).filter(Boolean);
        const state = a.status === "running" ? "실행 중" : a.backgroundRunning > 0 ? `백그라운드 ${a.backgroundRunning}` : a.requiresAttention ? `확인 필요(${a.attentionReason ?? "?"})` : a.status;
        const extra = [perms.length ? `권한 요청: ${perms.join(", ")}` : "", a.preview ? `마지막: ${clip(a.preview.text, 140)}` : ""].filter(Boolean).join(" | ");
        return `#${i + 1} ${a.title ?? "(제목 없음)"} — ${hosts.get(a.hostId) ?? a.hostId} · ${a.provider}${a.model ? `/${a.model}` : ""} · ${state} · id ${a.id}${extra ? `\n   ${extra}` : ""}`;
      })
      .join("\n");
  }

  private describe(op: Op): string {
    if (op.op === "status") return "즐겨찾기 현황";
    const a = this.resolve(op.agent);
    const name = `#${this.favorites().indexOf(a) + 1} ${a.title ?? a.id.slice(0, 8)}`;
    if (op.op === "read") return `${name} 대화 보기`;
    if (op.op === "send") return `${name}에게 보내기 (${op.mode === "steer" ? "지금 끼어들기" : op.mode === "interrupt" ? "멈추고 보내기" : "끝나면 보내기"}): ${clip(op.text ?? "", 160)}`;
    if (op.op === "stop") return `${name} 멈추기`;
    return `${name} 권한 요청 ${op.allow ? "허용" : "거절"}`;
  }

  private async run(op: Op): Promise<string> {
    if (op.op === "status") return this.brief();
    const a = this.resolve(op.agent);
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
      const conn = this.manager.connection(ref.hostId);
      const page: Any = await conn.api!.agents.ref(ref.agentId).timeline.refetch({ direction: "tail", limit: 80, projection: "projected" } as any);
      const entries: Any[] = page.entries ?? [];
      // The reply since the last user message (chunks joined), and what that message was.
      let i = entries.length - 1;
      const parts: string[] = [];
      while (i >= 0 && entries[i].item?.type !== "user_message") {
        if (entries[i].item?.type === "assistant_message") parts.unshift(String(entries[i].item.text ?? ""));
        i--;
      }
      const reply = parts.join("");
      const sig = `${entries[entries.length - 1]?.timestamp ?? ""}|${reply.length}`;
      if (!reply || sig === this.handled.get(key)) return;
      this.handled.set(key, sig);
      const fromHub = String(entries[i]?.item?.text ?? "").startsWith(RESULT_PREFIX);
      const rounds = fromHub ? (this.autoRounds.get(key) ?? 0) + 1 : 0;
      this.autoRounds.set(key, rounds);
      const { ops, errors } = parseOps(reply);
      if (!ops.length && !errors.length) return;
      const results: string[] = errors.map((e) => `오류: ${e}`);
      for (const op of ops) {
        let summary: string;
        try {
          summary = this.describe(op);
        } catch (e) {
          results.push(`오류: ${(e as Error).message}`);
          continue;
        }
        if (WRITE_OPS.has(op.op)) {
          this.pending.push({ id: randomUUID().slice(0, 8), op, summary, at: new Date().toISOString(), from: key });
          results.push(`${summary} → 사용자 확인을 기다립니다`);
        } else if (rounds >= MAX_AUTO_ROUNDS) {
          results.push(`${summary} → 자동 조회가 너무 많아 멈췄습니다. 사용자 메시지를 기다리세요.`);
        } else {
          try {
            results.push(`${summary}:\n${await this.run(op)}`);
          } catch (e) {
            results.push(`${summary} → 실패: ${(e as Error).message}`);
          }
        }
      }
      // Only reads (and errors) go back right away; write-only replies wait for the user's decision.
      if (ops.some((o) => !WRITE_OPS.has(o.op)) || errors.length) await this.report(key, results);
      this.onChange();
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
        result = await this.run(action.op);
      } catch (e) {
        result = `실패: ${(e as Error).message}`;
      }
    this.log.push({ at: new Date().toISOString(), summary: action.summary, result, from: action.from });
    this.onChange();
    // Report once that controller's last pending decision is made, so it hears everything together.
    if (!this.pending.some((p) => p.from === action.from)) {
      const done = this.log.slice(-10).filter((l) => l.from === action.from && Date.parse(l.at) >= Date.parse(action.at));
      await this.report(action.from, done.map((l) => `${l.summary} → ${l.result}`)).catch(() => {});
    }
    return result;
  }

  /** Drops what one controller (or, without a key, every controller) had waiting. */
  reset(key?: string): void {
    this.pending = key ? this.pending.filter((p) => p.from !== key) : [];
    for (const map of [this.handled, this.autoRounds]) key ? map.delete(key) : map.clear();
    this.onChange();
  }
}
