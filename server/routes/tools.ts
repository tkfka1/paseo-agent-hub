import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Ctx } from "./ctx.js";
import { actorOf, recordAudit } from "../audit.js";
import { paseoNotes, olderThan } from "../patchnotes.js";
import { ToolJobs } from "../toolJobs.js";
import { NpmLatest } from "../toolVersions.js";
import { TOOLS, buildRows, installCommand, toolOf, updateCommand, versionOf, type CheckResult, type HostProvider, type ToolDef } from "../tools.js";

type Any = Record<string, any>;
const INSTALL_MS = 15 * 60_000;

/** The script that installs or updates one npm tool on a host: npm if there is one, and the reason if not. */
export function npmScript(line: string, windows: boolean): string {
  if (windows) return `if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Write-Output "npm을 찾지 못했습니다. 이 호스트에 Node.js가 필요합니다."; exit 127 }; Write-Output "> ${line}"; ${line} 2>&1`;
  return [
    // nvm-managed Node is not on a login shell's PATH.
    '[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1',
    `if ! command -v npm >/dev/null 2>&1; then echo "npm을 찾지 못했습니다. 이 호스트에 Node.js가 필요합니다."; false; else echo "$ ${line}"; ${line} 2>&1; fi`,
  ].join("\n");
}

/** The script that prints a package's version on a host (its last line is read). */
export function versionScript(command: string, windows: boolean): string {
  return windows ? `${command} 2>&1 | Select-Object -Last 1` : `${command} 2>&1 | tail -n 1`;
}

/** One account of mcodex's pool, as the AI 도구 page shows it. */
export interface McodexAccount {
  /** 1-based, as `codex-multi-auth login --account` takes it. */
  number: number;
  label: string;
  plan: string | null;
  enabled: boolean;
  current: boolean;
  needsLogin: boolean;
  reason: string | null;
  /** Turned off from here (`account pause`): left out of the rotation, no login needed. */
  paused: boolean;
}

/** `codex-multi-auth account policy list --json` → the numbers (1-based) of the accounts that are paused. */
export function parseMcodexPaused(output: string): Set<number> {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  try {
    const data = JSON.parse(output.slice(start, end + 1)) as { accounts?: Array<{ index?: unknown; paused?: unknown }> };
    return new Set((data.accounts ?? []).filter((a) => a.paused === true && Number.isInteger(a.index)).map((a) => a.index as number));
  } catch {
    return new Set();
  }
}

/** `codex-multi-auth status --json` → the accounts (the JSON is the last {...} block of the output). */
export function parseMcodexStatus(output: string, paused: Set<number> = new Set()): McodexAccount[] {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("codex-multi-auth status 결과를 읽지 못했습니다.");
  let data: Any;
  try {
    data = JSON.parse(output.slice(start, end + 1));
  } catch {
    throw new Error("codex-multi-auth status 결과를 읽지 못했습니다.");
  }
  return ((data.accounts ?? []) as Any[]).map((a, i) => {
    const reason = typeof a.reason === "string" && a.reason ? a.reason : null;
    const block = typeof a.subscription?.automaticBlock === "string" ? a.subscription.automaticBlock : "";
    const label = String(a.label ?? "");
    const who = label.match(/[\w*.+-]+@[\w*.-]+/)?.[0];
    return {
      number: Number.isInteger(a.index) ? a.index + 1 : i + 1,
      label: `Account ${Number.isInteger(a.index) ? a.index + 1 : i + 1}${who ? ` (${who})` : ""}`,
      plan: a.subscription?.planLabel ?? a.subscription?.planType ?? null,
      enabled: a.enabled !== false,
      current: a.current === true,
      needsLogin: /re-?login|sign-?in required|token-invalid|needs login/i.test(`${reason ?? ""} ${block}`),
      reason,
      paused: paused.has(Number.isInteger(a.index) ? a.index + 1 : i + 1),
    };
  });
}

/**
 * Signs one account of mcodex's pool in again with the device code (a link and a code to enter on
 * any device): `login --device-auth --account N` updates that account. CODEX_TUI=1 makes it not ask
 * "add another account?" at the end, so it exits by itself.
 */
export function mcodexLoginScript(account: number, windows: boolean): string {
  const line = `codex-multi-auth login --device-auth --account ${account}`;
  return windows ? `$env:CODEX_TUI='1'; ${line}` : `CODEX_TUI=1 ${line} 2>&1`;
}

/** `codex-multi-auth account pause|unpause N`: out of the rotation (or back in) without signing in. */
export function mcodexPauseScript(account: number, paused: boolean): string {
  return `codex-multi-auth account ${paused ? "pause" : "unpause"} ${account}`;
}

/**
 * Routes: AI 도구. What each host has (Claude Code, Codex, …), whether there is a newer version, and
 * installing or updating one from here. Installs run only the commands written in server/tools.ts.
 */
export async function toolsRoutes(app: FastifyInstance, { manager, audit, auth, localUsage }: Ctx): Promise<void> {
  const jobs = new ToolJobs();
  /** What stops a running login (see /api/tool-jobs/:id/cancel). */
  const cancels = new Map<string, AbortController>();
  const npm = new NpmLatest();
  /** The hosts' own answers to "is there a newer version", per host and provider, with when they were asked. */
  const checks = new Map<string, Map<string, CheckResult>>();
  /** The version of a wrapper's package on each host (the host reports the program inside it, not the package). */
  const packageVersions = new Map<string, Map<string, string>>();
  let checkedAt: string | null = null;

  /** Reads what version of a wrapper's package a host has, by asking it. */
  async function readPackageVersion(hostId: string, tool: ToolDef): Promise<void> {
    if (!tool.wrapper) return;
    const conn = manager.connection(hostId);
    try {
      const r = await conn.runScript(versionScript(tool.wrapper.versionCommand, conn.isWindows), { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 30_000, onOutput: () => undefined });
      const v = r.code === 0 ? versionOf(r.output.split("\n").pop()) : null;
      const mine = packageVersions.get(hostId) ?? new Map<string, string>();
      if (v) mine.set(tool.id, v);
      else mine.delete(tool.id);
      packageVersions.set(hostId, mine);
    } catch {
      /* the host cannot run it now: the version stays unknown */
    }
  }

  const providersOf = async (hostId: string): Promise<{ version: string | null; providers: HostProvider[] }> => {
    const info = (await manager.connection(hostId).daemonInfo()) as { version?: string | null; providers?: HostProvider[] };
    return { version: info.version ?? null, providers: info.providers ?? [] };
  };

  async function view() {
    const latest = (await paseoNotes().catch(() => null))?.latest ?? null;
    const hosts = await Promise.all(
      manager.hosts().map(async (h) => {
        const base = { hostId: h.id, label: h.label, online: h.status === "online" };
        if (!base.online) return { ...base, paseo: null, tools: [], error: null as string | null };
        try {
          const info = await Promise.race([providersOf(h.id), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("호스트가 대답하지 않습니다.")), 10_000))]);
          const npmLatest = new Map<string, string>();
          for (const t of TOOLS) {
            const v = npm.peek(t.npm);
            if (v) npmLatest.set(t.npm, v);
          }
          return {
            ...base,
            paseo: { version: info.version, latest, behind: olderThan(info.version, latest) },
            tools: buildRows(info.providers, checks.get(h.id) ?? new Map(), npmLatest, jobs.latestOf(h.id), packageVersions.get(h.id) ?? new Map()),
            error: null as string | null,
          };
        } catch (error) {
          return { ...base, paseo: null, tools: [], error: (error as Error).message };
        }
      }),
    );
    return { hosts, checkedAt };
  }

  /** Asks each online host (a few at a time) whether its providers have a newer version, and npm for the tools it cannot ask. */
  async function check(hostIds: string[]): Promise<void> {
    await Promise.all(TOOLS.map((t) => npm.get(t.npm)));
    for (const hostId of hostIds) {
      let providers: HostProvider[];
      try {
        providers = (await providersOf(hostId)).providers;
      } catch {
        continue;
      }
      const next = new Map<string, CheckResult>();
      // A wrapper's version is its package's: asked of the host itself.
      for (const t of TOOLS.filter((x) => x.wrapper && providers.find((p) => p.provider === x.id)?.available)) await readPackageVersion(hostId, t);
      // The host's updater only knows the program inside a wrapper, so a wrapper is not asked.
      const todo = providers.filter((p) => p.available && p.canUpdate && !toolOf(p.provider)?.wrapper);
      const worker = async () => {
        for (let p = todo.shift(); p; p = todo.shift()) {
          const r = (await Promise.race([manager.connection(hostId).maintain("check", p.provider), new Promise((res) => setTimeout(() => res(null), 25_000))]).catch(() => null)) as Any | null;
          if (r?.status) next.set(p.provider, { status: r.status, versions: r.versions });
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      checks.set(hostId, next);
    }
    checkedAt = new Date().toISOString();
  }

  app.get("/api/tools", async () => view());
  app.post("/api/tools/check", async (request) => {
    const { hostId } = z.object({ hostId: z.string().min(1).max(100).optional() }).parse(request.body ?? {});
    const online = manager.hosts().filter((h) => h.status === "online" && (!hostId || h.id === hostId));
    await check(online.map((h) => h.id));
    return view();
  });
  app.get("/api/tool-jobs", async () => ({ jobs: jobs.list() }));

  /** Starts an install or an update of one tool on one host. */
  const action = (kind: "install" | "update") =>
    async (request: FastifyRequest) => {
      const { hostId, tool } = request.params as Record<string, string>;
      const host = manager.hosts().find((h) => h.id === hostId);
      if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
      const conn = manager.connection(hostId);
      const { providers } = await providersOf(hostId);
      const def = toolOf(tool);
      // A wrapper the host has not been told about yet is something to install, not an unknown tool.
      const p = providers.find((x) => x.provider === tool) ?? (def?.wrapper ? { provider: tool, available: false, version: null, canUpdate: false } : undefined);
      if (!p) throw Object.assign(new Error("이 호스트가 모르는 도구입니다."), { statusCode: 404 });
      let run;
      if (kind === "install") {
        if (!def) throw Object.assign(new Error("허브가 설치할 수 없는 도구입니다. 설치 방법은 해당 도구의 문서를 보세요."), { statusCode: 400, code: "not_installable" });
        if (p.available) throw Object.assign(new Error("이미 설치되어 있습니다."), { statusCode: 409, code: "already_installed" });
        const needs = def.wrapper?.needs;
        if (needs && !providers.find((x) => x.provider === needs)?.available) throw Object.assign(new Error(`${toolOf(needs)?.label ?? needs}가 먼저 설치되어 있어야 합니다.`), { statusCode: 409, code: "needs_other_tool" });
        const script = npmScript(installCommand(def), conn.isWindows);
        run = async (output: (t: string) => void) => {
          const r = await conn.runScript(script, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: INSTALL_MS, onOutput: output });
          if (r.code !== 0) throw new Error(r.code === null ? "시간이 너무 오래 걸려 멈췄습니다. 호스트에서 확인해 주세요." : `설치하지 못했습니다 (종료 코드 ${r.code}). 아래 출력을 보세요.`);
          // A wrapper is a provider of the host's own configuration: tell the host about it.
          if (def.wrapper) await conn.ensureProvider(def.id, def.wrapper.provider);
          // The host looks for the tool again, so it shows as installed.
          await conn.refreshProviders().catch(() => undefined);
          await readPackageVersion(hostId, def);
          return def.wrapper?.after ?? "설치했습니다.";
        };
      } else {
        if (!p.available) throw Object.assign(new Error("설치되어 있지 않아 업데이트할 수 없습니다."), { statusCode: 409, code: "not_installed" });
        if (p.canUpdate && !def?.wrapper) {
          run = async (output: (t: string) => void) => {
            const message = await conn.updateProviderAndWait(tool, { timeoutMs: INSTALL_MS, onOutput: output });
            await conn.refreshProviders().catch(() => undefined);
            return message || "업데이트했습니다.";
          };
        } else if (def) {
          const script = npmScript(updateCommand(def), conn.isWindows);
          run = async (output: (t: string) => void) => {
            const r = await conn.runScript(script, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: INSTALL_MS, onOutput: output });
            if (r.code !== 0) throw new Error(r.code === null ? "시간이 너무 오래 걸려 멈췄습니다. 호스트에서 확인해 주세요." : `업데이트하지 못했습니다 (종료 코드 ${r.code}). 아래 출력을 보세요.`);
            await conn.refreshProviders().catch(() => undefined);
            await readPackageVersion(hostId, def);
            return "업데이트했습니다.";
          };
        } else throw Object.assign(new Error("허브가 업데이트할 수 없는 도구입니다."), { statusCode: 400, code: "not_updatable" });
      }
      request.log.warn({ hostId, tool, kind, ip: request.ip }, "tool install/update started from the hub");
      const job = jobs.start({ hostId, tool, kind, run });
      checks.get(hostId)?.delete(tool);
      recordAudit(audit, { action: `tool.${kind}`, actor: actorOf(request, auth), ip: request.ip, detail: { hostId, tool } });
      return { job };
    };
  /** mcodex's accounts on a host, and which ones need signing in again. */
  app.get("/api/hosts/:hostId/mcodex/accounts", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const conn = manager.connection(hostId);
    const run = (line: string) => conn.runScript(conn.isWindows ? line : `${line} 2>/dev/null`, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 60_000, onOutput: () => undefined });
    const r = await run("codex-multi-auth status --json");
    if (r.code !== 0) throw Object.assign(new Error(r.code === null ? "codex-multi-auth가 응답하지 않습니다." : "이 호스트에서 codex-multi-auth를 실행하지 못했습니다."), { statusCode: 502 });
    // Which ones are turned off is a policy of its own, in another command (older versions have none).
    const p = await run("codex-multi-auth account policy list --json").catch(() => null);
    return { accounts: parseMcodexStatus(r.output, p?.code === 0 ? parseMcodexPaused(p.output) : new Set()) };
  });

  /** Turns one mcodex account off (left out of the rotation, no login needed) or back on. */
  app.post("/api/hosts/:hostId/mcodex/pause", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const { account, paused } = z.object({ account: z.number().int().min(1).max(50), paused: z.boolean() }).parse(request.body ?? {});
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const conn = manager.connection(hostId);
    request.log.warn({ hostId, account, paused, ip: request.ip }, "mcodex account turned off/on from the hub");
    const r = await conn.runScript(mcodexPauseScript(account, paused), { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 30_000, onOutput: () => undefined });
    if (r.code !== 0) throw Object.assign(new Error(r.code === null ? "호스트가 응답하지 않습니다." : `바꾸지 못했습니다: ${r.output.trim().split("\n").pop() ?? ""}`), { statusCode: 502 });
    // The usage shows the account as off (or on) right away.
    await localUsage.refreshNow(hostId);
    return { ok: true };
  });

  /** Stops a login that is waiting for its code (it holds the host's one job slot for up to 20 minutes). */
  app.post("/api/tool-jobs/:id/cancel", async (request) => {
    const { id } = request.params as Record<string, string>;
    const job = jobs.get(id);
    if (!job) throw Object.assign(new Error("그 작업을 찾을 수 없습니다."), { statusCode: 404 });
    if (job.status !== "running") return { job };
    const stop = cancels.get(id);
    if (!stop) throw Object.assign(new Error("이 작업은 멈출 수 없습니다."), { statusCode: 400, code: "not_cancellable" });
    stop.abort();
    return { job };
  });

  /** Signs one mcodex account in again (device code); the page shows the link and code from the job's output. */
  app.post("/api/hosts/:hostId/mcodex/login", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const { account } = z.object({ account: z.number().int().min(1).max(50) }).parse(request.body ?? {});
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const conn = manager.connection(hostId);
    const script = mcodexLoginScript(account, conn.isWindows);
    request.log.warn({ hostId, account, ip: request.ip }, "mcodex login started from the hub");
    const stop = new AbortController();
    const job = jobs.start({
      hostId,
      tool: "mcodex",
      kind: "login",
      run: async (output) => {
        const r = await conn.runScript(script, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 20 * 60_000, onOutput: output, signal: stop.signal }).finally(() => cancels.delete(job.id));
        if (r.aborted) throw new Error("로그인을 취소했습니다.");
        if (r.code !== 0) throw new Error(r.code === null ? "로그인을 기다리다 시간이 지났습니다. 다시 해 주세요." : `로그인하지 못했습니다 (종료 코드 ${r.code}). 아래 출력을 보세요.`);
        // The usage was read before this: read it again now, so it does not show the old state for half an hour.
        await localUsage.refreshNow(hostId);
        return `Account ${account}에 다시 로그인했습니다.`;
      },
    });
    cancels.set(job.id, stop);
    return { job };
  });

  app.post("/api/hosts/:hostId/tools/:tool/install", action("install"));
  app.post("/api/hosts/:hostId/tools/:tool/update", action("update"));
}
