/**
 * "모든 호스트 한 번에 업데이트": what has to be updated on each host, in the order it is done, and how
 * far it got. The plan is made from what the AI 도구 page shows; the work is done by the routes, which
 * run one step at a time, one host at a time (a host takes one job at a time, and an update of Paseo
 * drops the host for a while).
 */
import { randomUUID } from "node:crypto";
import type { ToolRow } from "./tools.js";

export type StepStatus = "waiting" | "running" | "done" | "failed" | "skipped";

export interface FleetStep {
  /** "paseo" is the host's own Paseo; "tool" is one of its AI tools. */
  kind: "paseo" | "tool";
  tool: string | null;
  label: string;
  /** "0.20.2 → 0.22.4" */
  change: string | null;
  status: StepStatus;
  message: string | null;
}

export interface FleetHost {
  hostId: string;
  label: string;
  status: StepStatus;
  steps: FleetStep[];
}

export interface FleetRun {
  id: string;
  startedAt: string;
  finishedAt: string | null;
  status: "running" | "done" | "cancelled";
  hosts: FleetHost[];
}

export interface PlanHost {
  hostId: string;
  label: string;
  online: boolean;
  paseo: { version: string | null; latest: string | null; behind: boolean } | null;
  tools: Array<Pick<ToolRow, "id" | "label" | "version" | "latest" | "update" | "updateVia">>;
  /** Agents running on the host now. */
  running: number;
}

/**
 * The steps for every online host with something to update. Paseo goes first (an old one cannot even
 * run what the tool updates need), then the tools in the page's order. A host with agents running
 * keeps its Paseo as it is (updating it stops them) unless `includeBusy`.
 */
export function planFleet(hosts: PlanHost[], options: { includeBusy?: boolean } = {}): FleetHost[] {
  const out: FleetHost[] = [];
  for (const h of hosts) {
    if (!h.online) continue;
    const steps: FleetStep[] = [];
    if (h.paseo?.behind) {
      const busy = h.running > 0 && !options.includeBusy;
      steps.push({
        kind: "paseo",
        tool: null,
        label: "Paseo",
        change: `${h.paseo.version ?? "?"} → ${h.paseo.latest ?? "?"}`,
        status: busy ? "skipped" : "waiting",
        message: busy ? `실행 중인 에이전트 ${h.running}개가 멈추므로 건너뜁니다` : null,
      });
    }
    for (const t of h.tools) {
      if (t.update !== "available" || !t.updateVia) continue;
      steps.push({ kind: "tool", tool: t.id, label: t.label, change: `${t.version ?? "?"} → ${t.latest ?? "?"}`, status: "waiting", message: null });
    }
    if (steps.length) out.push({ hostId: h.hostId, label: h.label, status: steps.every((s) => s.status === "skipped") ? "skipped" : "waiting", steps });
  }
  return out;
}

export function newRun(hosts: FleetHost[]): FleetRun {
  return { id: randomUUID(), startedAt: new Date().toISOString(), finishedAt: null, status: "running", hosts };
}

/** How a host ended, from its steps. */
export function hostStatus(steps: FleetStep[]): StepStatus {
  if (steps.some((s) => s.status === "failed")) return "failed";
  if (steps.every((s) => s.status === "skipped")) return "skipped";
  return "done";
}
