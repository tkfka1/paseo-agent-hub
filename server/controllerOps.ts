/**
 * The parts of the favorites' controller that need no hosts: the ```hub op format and its parser, the
 * config and log shapes, and the auto-allow rule check. See controller.ts for how they are used.
 */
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
/** Per chat agent: wiki documents it is given as context. */
export interface ControllerScope {
  wiki: string[];
}
export interface FavoritesConfig {
  /** Tell controllers when one of their favorites finishes, fails or asks for a permission. */
  notify: boolean;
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
export const DEFAULT_CONFIG: FavoritesConfig = { notify: true, rules: [], scopes: {}, routes: [] };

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
