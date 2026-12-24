import type { AuditEntry } from "./api";

export interface HistoryRow {
  id: string;
  at: string;
  ok: boolean | null;
  /** "서버1 · Claude Code 업데이트" */
  what: string;
  /** How it ended, or why not. */
  result: string;
}

const KINDS: Record<string, string> = {
  "tool.install.result": "설치",
  "tool.update.result": "업데이트",
  "tool.login.result": "로그인",
  "host.update-daemon.result": "Paseo 업데이트",
};

/**
 * What was done to the hosts' tools, as the audit trail has it (only the ends: what started and did not
 * end shows as running in the page), newest first. `hosts` and `tools` give names for ids.
 */
export function toolHistory(entries: AuditEntry[], hosts: Map<string, string>, tools: Map<string, string>, limit = 30): HistoryRow[] {
  const out: HistoryRow[] = [];
  for (const e of entries) {
    const kind = KINDS[e.action];
    if (!kind) continue;
    const d = e.detail ?? {};
    const host = hosts.get(String(d.hostId ?? "")) ?? String(d.hostId ?? "");
    const tool = e.action === "host.update-daemon.result" ? "" : (tools.get(String(d.tool ?? "")) ?? String(d.tool ?? ""));
    const ok = d.status === "succeeded" ? true : d.status === "failed" ? false : null;
    const change = d.from && d.to ? `${d.from} → ${d.to}` : "";
    const text = String(d.message ?? "").replace(/\s+/g, " ").trim();
    out.push({
      id: e.id,
      at: e.at,
      ok,
      what: `${host} · ${tool ? `${tool} ` : ""}${kind}`,
      result: [ok === true ? "성공" : ok === false ? "실패" : "", change, ok === false ? text.slice(0, 120) : ""].filter(Boolean).join(" · "),
    });
    if (out.length >= limit) break;
  }
  return out;
}
