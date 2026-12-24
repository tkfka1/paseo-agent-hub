/**
 * Installs and updates the hub runs on a host. One at a time per host (two npm installs at once can
 * break each other), kept in memory for a while so a page that was closed finds them again.
 */
import { randomUUID } from "node:crypto";
import type { JobView } from "./tools.js";

const KEEP = 40;
const KEEP_MS = 6 * 3_600_000;
/** What is kept of a job's output: its end, which is where the error is. */
const OUTPUT_CHARS = 12_000;

export interface JobRun {
  /**
   * Gets output as it appears (the whole text so far); resolves when the job is done, or throws why
   * not. `job` is the job's own record, for what a job shows besides its output (a sign-in's link).
   */
  (output: (text: string) => void, job: JobView): Promise<string | void>;
}

export class ToolJobs {
  private readonly jobs: JobView[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  /** Starts a job unless one is already running on the host; the job runs in the background. */
  start(args: { hostId: string; tool: string; kind: JobView["kind"]; run: JobRun; onDone?: (job: JobView) => void }): JobView {
    const busy = this.jobs.find((j) => j.hostId === args.hostId && j.status === "running");
    if (busy) throw Object.assign(new Error(`이 호스트에서 ${busy.tool} ${busy.kind === "install" ? "설치" : busy.kind === "login" ? "로그인" : "업데이트"}가 진행 중입니다. 끝난 뒤에 해 주세요.`), { statusCode: 409, code: "tool_busy" });
    const job: JobView = { id: randomUUID(), hostId: args.hostId, tool: args.tool, kind: args.kind, status: "running", output: "", message: null, startedAt: new Date(this.now()).toISOString(), finishedAt: null };
    this.jobs.unshift(job);
    this.trim();
    void args
      .run((text) => void (job.output = text.length > OUTPUT_CHARS ? `…${text.slice(-OUTPUT_CHARS)}` : text), job)
      .then((message) => {
        job.status = "succeeded";
        job.message = message ?? null;
      })
      .catch((error: Error) => {
        job.status = "failed";
        job.message = error.message;
      })
      .finally(() => {
        job.finishedAt = new Date(this.now()).toISOString();
        try {
          args.onDone?.(job);
        } catch {
          /* what is done with a result must not break the job */
        }
      });
    return job;
  }

  get(id: string): JobView | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** The newest job of each tool on a host. */
  latestOf(hostId: string): Map<string, JobView> {
    const out = new Map<string, JobView>();
    for (const j of this.jobs) if (j.hostId === hostId && !out.has(j.tool)) out.set(j.tool, j);
    return out;
  }

  list(): JobView[] {
    return [...this.jobs];
  }

  private trim(): void {
    const old = this.now() - KEEP_MS;
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      const j = this.jobs[i];
      if (j.status !== "running" && (i >= KEEP || Date.parse(j.finishedAt ?? j.startedAt) < old)) this.jobs.splice(i, 1);
    }
  }
}
