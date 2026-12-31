import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { Ctx } from "./ctx.js";
import { actorOf, recordAudit } from "../audit.js";
import { paseoNotes, olderThan } from "../patchnotes.js";
import { ToolJobs } from "../toolJobs.js";
import { NpmLatest } from "../toolVersions.js";
import { hostStatus, newRun, planFleet, type FleetRun } from "../fleet.js";
import { nativeOf, NATIVE_TOOLS, type NativeCheck } from "../nativeTools.js";
import { deleteLine, parseDeleteOutput } from "../mcodexDelete.js";
import { failureReason, loginLine, loginOf, parseLoginOutput } from "../logins.js";
import { TOOLS, buildRows, installCommand, toolOf, updateCommand, versionOf, type CheckResult, type HostProvider, type JobView, type ToolDef } from "../tools.js";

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
  /** The account's e-mail as the list shows it (it may be masked), for the check before deleting. */
  email: string | null;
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
      email: who ?? null,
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
export function mcodexLoginScript(account: number | undefined, windows: boolean): string {
  const line = `codex-multi-auth login --device-auth${account ? ` --account ${account}` : ""}`;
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
  /** What Kiro and Grok said about a newer version, per host (they are asked, not the host's Paseo). */
  const nativeChecks = new Map<string, Map<string, NativeCheck>>();
  let checkedAt: string | null = null;

  async function readNativeCheck(hostId: string, toolId: string): Promise<void> {
    const native = nativeOf(toolId);
    if (!native) return;
    const conn = manager.connection(hostId);
    try {
      const r = await conn.runScript(conn.isWindows ? native.check : `${native.check} 2>&1`, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 45_000, onOutput: () => undefined });
      const mine = nativeChecks.get(hostId) ?? new Map<string, NativeCheck>();
      mine.set(toolId, r.code === 0 ? native.parse(r.output) : { version: null, latest: null, available: null });
      nativeChecks.set(hostId, mine);
    } catch {
      /* the host cannot answer now: the version stays as it was */
    }
  }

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
        if (!base.online) return { ...base, running: 0, paseo: null, tools: [], error: null as string | null };
        try {
          const info = await Promise.race([providersOf(h.id), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("호스트가 대답하지 않습니다.")), 10_000))]);
          const npmLatest = new Map<string, string>();
          for (const t of TOOLS) {
            const v = npm.peek(t.npm);
            if (v) npmLatest.set(t.npm, v);
          }
          return {
            ...base,
            running: manager.connection(h.id).runningAgents(),
            paseo: { version: info.version, latest, behind: olderThan(info.version, latest) },
            tools: buildRows(info.providers, checks.get(h.id) ?? new Map(), npmLatest, jobs.latestOf(h.id), packageVersions.get(h.id) ?? new Map(), nativeChecks.get(h.id) ?? new Map()),
            error: null as string | null,
          };
        } catch (error) {
          return { ...base, running: 0, paseo: null, tools: [], error: (error as Error).message };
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
      // Kiro and Grok have no updater in Paseo: each is asked itself.
      for (const t of NATIVE_TOOLS.filter((x) => providers.find((p) => p.provider === x.id)?.available)) await readNativeCheck(hostId, t.id);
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
  // The hub's own headless browser, which agents on any connected host can use through Paseo's browser tools.
  // The hub browser's tabs on the hub's own 브라우저 screen: what agents opened, a picture of each, and using it by hand.
  const browserOf = () => {
    const b = manager.browserHosts;
    if (!b || b.status().problem) throw Object.assign(new Error("허브 브라우저가 꺼져 있습니다."), { statusCode: 409, code: "browser_off" });
    return b.browser;
  };
  const tabId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  const tabError = (e: unknown) => {
    const c = (e as { code?: string }).code;
    if (c === "browser_tab_not_found" || c === "browser_tab_closed") return Object.assign(e as Error, { statusCode: 404 });
    if (c === "browser_denied") return Object.assign(e as Error, { statusCode: 403 });
    return Object.assign(e as Error, { statusCode: 422 });
  };
  app.get("/api/browser/tabs", async () => {
    const tabs = await browserOf().list();
    const titleOf = (hostId: string | null, agentId: string | null) => {
      if (!hostId || !agentId) return null;
      const a = manager.agents().find((x) => x.hostId === hostId && x.id === agentId);
      return a ? a.title ?? a.provider : null;
    };
    const label = (hostId: string | null) => manager.hosts().find((h) => h.id === hostId)?.label ?? null;
    return { tabs: tabs.map((t) => ({ ...t, hostLabel: label(t.hostId), agentTitle: titleOf(t.hostId, t.agentId) })) };
  });
  // A person opens a tab for an agent from its chat; the agent sees it in browser_list_tabs (same workspace).
  app.post("/api/browser/tabs", async (request) => {
    const body = z.object({ hostId: z.string().min(1).max(100), agentId: z.string().min(1).max(100), url: z.string().max(2000).optional() }).parse(request.body);
    const agent = manager.agents().find((a) => a.hostId === body.hostId && a.id === body.agentId);
    if (!agent) throw Object.assign(new Error("에이전트를 찾을 수 없습니다."), { statusCode: 404 });
    let url = body.url?.trim() || undefined;
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    const made = await browserOf()
      .execute({ command: "new_tab", args: url ? { url } : {} }, { workspaceId: agent.workspaceId ?? "hub", agentId: agent.id, hostId: agent.hostId })
      .catch((e) => Promise.reject(tabError(e)));
    return { browserId: made.result.browserId as string };
  });
  app.get("/api/browser/tabs/:id/view", async (request, reply) => {
    const id = tabId.parse((request.params as Record<string, string>).id);
    const shot = await browserOf().view(id).catch((e) => Promise.reject(tabError(e)));
    reply.header("content-type", "image/jpeg");
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-view-width", String(shot.width));
    reply.header("x-view-height", String(shot.height));
    return reply.send(shot.jpeg);
  });
  const tabInput = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("click"), x: z.number().min(0).max(10_000), y: z.number().min(0).max(100_000) }),
    z.object({ kind: z.literal("type"), text: z.string().min(1).max(2000) }),
    z.object({ kind: z.literal("key"), key: z.enum(["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]) }),
    z.object({ kind: z.literal("resize"), width: z.number().int().min(320).max(2560), height: z.number().int().min(240).max(2000), mobile: z.boolean().optional(), scale: z.number().min(1).max(3).optional() }),
    z.object({ kind: z.literal("scroll"), deltaY: z.number().min(-20_000).max(20_000), deltaX: z.number().min(-20_000).max(20_000).optional() }),
    z.object({ kind: z.literal("navigate"), url: z.string().min(1).max(2000) }),
    z.object({ kind: z.literal("back") }),
    z.object({ kind: z.literal("forward") }),
    z.object({ kind: z.literal("reload") }),
  ]);
  app.post("/api/browser/tabs/:id/input", async (request) => {
    const id = tabId.parse((request.params as Record<string, string>).id);
    const action = tabInput.parse(request.body);
    if (action.kind === "navigate" && !/^https?:\/\//i.test(action.url)) action.url = `https://${action.url}`;
    await browserOf().input(id, action).catch((e) => Promise.reject(tabError(e)));
    return { ok: true };
  });
  app.delete("/api/browser/tabs/:id", async (request) => {
    const id = tabId.parse((request.params as Record<string, string>).id);
    return { closed: await browserOf().closeTab(id) };
  });
  app.get("/api/browser-host", async () => manager.browserHosts?.status() ?? { enabled: false, problem: "꺼져 있습니다 (HUB_BROWSER=1로 켭니다)", tabs: 0, hosts: 0, allowPrivate: false, mode: "local" });
  app.post("/api/tools/check", async (request) => {
    const { hostId } = z.object({ hostId: z.string().min(1).max(100).optional() }).parse(request.body ?? {});
    const online = manager.hosts().filter((h) => h.status === "online" && (!hostId || h.id === hostId));
    await check(online.map((h) => h.id));
    return view();
  });
  app.get("/api/tool-jobs", async () => ({ jobs: jobs.list() }));

  /** Starts an install or an update of one tool on one host (the checks first: it throws why not). */
  async function startToolJob(args: { hostId: string; tool: string; kind: "install" | "update"; ip?: string; actor?: string }): Promise<JobView> {
    const { hostId, tool, kind } = args;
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
      const native = nativeOf(tool);
      if (native && !p.canUpdate) {
        // Kiro, Grok: the tool updates itself.
        run = async (output: (t: string) => void) => {
          const r = await conn.runScript(conn.isWindows ? native.update : `${native.update} 2>&1`, { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: INSTALL_MS, onOutput: output });
          if (r.code !== 0) throw new Error(r.code === null ? "시간이 너무 오래 걸려 멈췄습니다. 호스트에서 확인해 주세요." : `업데이트하지 못했습니다 (종료 코드 ${r.code}). 아래 출력을 보세요.`);
          await conn.refreshProviders().catch(() => undefined);
          await readNativeCheck(hostId, tool);
          return "업데이트했습니다.";
        };
      } else if (p.canUpdate && !def?.wrapper) {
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
    const job = jobs.start({
      hostId,
      tool,
      kind,
      run,
      onDone: (j) => recordAudit(audit, { action: `tool.${kind}.result`, actor: args.actor, ip: args.ip, detail: { hostId, tool, status: j.status, message: j.message } }),
    });
    checks.get(hostId)?.delete(tool);
    recordAudit(audit, { action: `tool.${kind}`, actor: args.actor, ip: args.ip, detail: { hostId, tool } });
    return job;
  }
  const action = (kind: "install" | "update") =>
    async (request: FastifyRequest) => {
      const { hostId, tool } = request.params as Record<string, string>;
      request.log.warn({ hostId, tool, kind, ip: request.ip }, "tool install/update started from the hub");
      return { job: await startToolJob({ hostId, tool, kind, ip: request.ip, actor: actorOf(request, auth) }) };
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

  /**
   * Starts a sign-in on a host: the tool's own login command in a terminal, whose link and code the
   * page shows. One job at a time per host; it ends when the command does, is cancelled, or after 20 minutes.
   */
  function beginLogin(request: FastifyRequest, args: { hostId: string; tool: string; label: string; mode: "device" | "paste" | "terminal"; hint: string | null; script: string; done: (host: string) => Promise<string> }): JobView {
    const { hostId } = args;
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const conn = manager.connection(hostId);
    const stop = new AbortController();
    const job = jobs.start({
      hostId,
      tool: args.tool,
      kind: "login",
      onDone: (j) => recordAudit(audit, { action: "tool.login.result", actor: actorOf(request, auth), ip: request.ip, detail: { hostId, tool: args.tool, status: j.status, message: j.message } }),
      run: async (output, self) => {
        const info: NonNullable<JobView["login"]> = { mode: args.mode, url: null, code: null, waiting: false, signedIn: false, terminalId: null, hint: args.hint, label: args.label };
        self.login = info;
        const r = await conn
          .runScript(args.script, {
            marker: `__HUB_${randomBytes(6).toString("hex")}__`,
            timeoutMs: 20 * 60_000,
            signal: stop.signal,
            onTerminal: (id) => void (info.terminalId = id),
            onOutput: (text) => {
              output(text);
              // The link and the code stay once seen: a terminal that is resized cuts them into other lines.
              const p = parseLoginOutput(text);
              info.url ||= p.url;
              info.code ||= p.code;
              info.waiting = p.waiting;
              info.signedIn ||= p.signedIn;
            },
          })
          .finally(() => cancels.delete(self.id));
        if (r.aborted) throw new Error("로그인을 취소했습니다.");
        if (r.code !== 0) {
          const why = failureReason(r.output);
          throw new Error(r.code === null ? "로그인을 기다리다 시간이 지났습니다. 다시 해 주세요." : why ? `로그인하지 못했습니다: ${why}` : `로그인하지 못했습니다 (종료 코드 ${r.code}). 아래 출력을 보세요.`);
        }
        // The usage was read before this: read it again now, so it does not show the old state for half an hour.
        await localUsage.refreshNow(hostId);
        await conn.refreshProviders().catch(() => undefined);
        return args.done(hostId);
      },
    });
    cancels.set(job.id, stop);
    request.log.warn({ hostId, tool: args.tool, ip: request.ip }, "sign-in started from the hub");
    recordAudit(audit, { action: "tool.login", actor: actorOf(request, auth), ip: request.ip, detail: { hostId, tool: args.tool } });
    return job;
  }

  /** Signs one mcodex account in again (device code), or adds a new account (no number). */
  app.post("/api/hosts/:hostId/mcodex/login", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const { account } = z.object({ account: z.number().int().min(1).max(50).optional() }).parse(request.body ?? {});
    const conn = manager.connection(hostId);
    const script = mcodexLoginScript(account, conn.isWindows);
    return {
      job: beginLogin(request, {
        hostId,
        tool: "mcodex",
        label: "mCodex",
        mode: "device",
        hint: null,
        script,
        done: async () => (account ? `Account ${account}에 다시 로그인했습니다.` : "계정을 추가했습니다."),
      }),
    };
  });

  /** Deletes one mcodex account (its own delete, with a copy of the accounts file kept on the host). */
  app.post("/api/hosts/:hostId/mcodex/delete", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const { account, email } = z.object({ account: z.number().int().min(1).max(50), email: z.string().max(200) }).parse(request.body ?? {});
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const conn = manager.connection(hostId);
    request.log.warn({ hostId, account, ip: request.ip }, "mcodex account deleted from the hub");
    const r = await conn.runScript(deleteLine(account, email, conn.isWindows), { marker: `__HUB_${randomBytes(6).toString("hex")}__`, timeoutMs: 90_000, onOutput: () => undefined });
    const result = parseDeleteOutput(r.output);
    recordAudit(audit, { action: "mcodex.delete", actor: actorOf(request, auth), ip: request.ip, detail: { hostId, account, status: result.ok ? "succeeded" : "failed", message: result.error ?? null } });
    if (!result.ok) throw Object.assign(new Error(result.error ?? "지우지 못했습니다."), { statusCode: 409, code: "delete_failed" });
    await localUsage.refreshNow(hostId);
    return result;
  });

  /**
   * mcodex's own account menu in a terminal (pick an account, delete it, add one): there is no command
   * that deletes an account, only this menu. Ends when the user leaves the menu.
   */
  app.post("/api/hosts/:hostId/mcodex/manage", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    return {
      job: beginLogin(request, {
        hostId,
        tool: "mcodex",
        label: "mCodex 계정 관리",
        mode: "terminal",
        hint: "계정을 고르고 삭제(Delete)하거나 새 계정을 넣을 수 있습니다. 화살표와 Enter로 고르고, 끝나면 메뉴에서 나오기(Esc 또는 q)를 하세요.",
        script: "codex-multi-auth login",
        done: async () => "계정 관리를 마쳤습니다.",
      }),
    };
  });

  /** Signs a tool in on a host (the tool's own command: see server/logins.ts). `relogin` signs it out first. */
  app.post("/api/hosts/:hostId/logins/:provider", async (request) => {
    const { hostId, provider } = request.params as Record<string, string>;
    const { relogin } = z.object({ relogin: z.boolean().optional() }).parse(request.body ?? {});
    const def = loginOf(provider);
    if (!def) throw Object.assign(new Error("허브가 로그인을 도울 수 없는 도구입니다. 호스트에서 직접 로그인해 주세요."), { statusCode: 400, code: "not_loginable" });
    const { providers } = await providersOf(hostId);
    if (!providers.find((p) => p.provider === provider)?.available) throw Object.assign(new Error(`${def.label}이(가) 이 호스트에 설치되어 있지 않습니다.`), { statusCode: 409, code: "not_installed" });
    const conn = manager.connection(hostId);
    return {
      job: beginLogin(request, { hostId, tool: provider, label: def.label, mode: def.mode, hint: def.hint ?? null, script: loginLine(def, { relogin }, conn.isWindows), done: async () => `${def.label}에 로그인했습니다.` }),
    };
  });

  /** Types what the user pasted (the code a sign-in page showed) into a running sign-in. */
  app.post("/api/tool-jobs/:id/input", async (request) => {
    const { id } = request.params as Record<string, string>;
    const { text } = z.object({ text: z.string().min(1).max(4096) }).parse(request.body ?? {});
    const job = jobs.get(id);
    if (!job) throw Object.assign(new Error("그 작업을 찾을 수 없습니다."), { statusCode: 404 });
    if (job.status !== "running" || job.kind !== "login" || !job.login?.terminalId) throw Object.assign(new Error("지금 입력을 받는 로그인이 아닙니다."), { statusCode: 409, code: "not_waiting" });
    manager.connection(job.hostId).typeInto(job.login.terminalId, `${text.replace(/[\r\n]+$/, "")}\r`);
    return { ok: true };
  });

  /**
   * A host's own Paseo, updated and followed to the end: the host drops its line while it restarts
   * (not an error), and the update is over when it is back with another version.
   */
  async function updatePaseoOnHost(hostId: string, actor?: string, ip?: string): Promise<string> {
    const conn = manager.connection(hostId);
    const before = (await providersOf(hostId).catch(() => null))?.version ?? null;
    recordAudit(audit, { action: "host.update-daemon", actor, ip, detail: { hostId, from: before } });
    try {
      const r = (await conn.maintain("update-daemon")) as { success?: boolean; error?: string | null } | null;
      if (r && r.success === false) throw new Error(r.error ?? "이유를 알 수 없습니다");
    } catch (e) {
      const m = (e as Error).message;
      // The host restarting drops the line; a second press while one runs is told so.
      if (!/already[_ ]updating|already in progress|disconnect|closed|timeout|연결/i.test(m)) {
        recordAudit(audit, { action: "host.update-daemon.result", actor, ip, detail: { hostId, status: "failed", message: m } });
        throw e;
      }
    }
    for (let i = 0; i < 90; i++) {
      await new Promise((r) => setTimeout(r, 4000));
      const now = manager.hosts().find((h) => h.id === hostId);
      if (now?.status !== "online") continue;
      const v = (await providersOf(hostId).catch(() => null))?.version ?? null;
      if (v && v !== before) {
        recordAudit(audit, { action: "host.update-daemon.result", actor, ip, detail: { hostId, status: "succeeded", from: before, to: v } });
        return v;
      }
    }
    recordAudit(audit, { action: "host.update-daemon.result", actor, ip, detail: { hostId, status: "failed", message: "6분 안에 새 버전으로 돌아오지 않았습니다" } });
    throw new Error("6분이 지나도 새 버전으로 돌아오지 않았습니다. 호스트를 확인해 주세요.");
  }

  /** Updates the host's Paseo as a job (shown and followed like any other), until it is back with a newer version. */
  app.post("/api/hosts/:hostId/paseo/update", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const host = manager.hosts().find((h) => h.id === hostId);
    if (!host || host.status !== "online") throw Object.assign(new Error("호스트가 연결되어 있지 않습니다."), { statusCode: 409, code: "host_offline" });
    const who = { actor: actorOf(request, auth), ip: request.ip };
    request.log.warn({ hostId, ip: request.ip }, "paseo update started from the hub");
    const job = jobs.start({
      hostId,
      tool: "paseo",
      kind: "update",
      run: async (output) => {
        output("Paseo를 업데이트하는 중입니다. 호스트가 잠깐 끊겼다가 돌아옵니다.");
        const v = await updatePaseoOnHost(hostId, who.actor, who.ip);
        return `Paseo를 v${v}로 올렸습니다.`;
      },
    });
    return { job };
  });

  // ---- 모든 호스트 한 번에 업데이트 ----
  let fleet: FleetRun | null = null;
  let fleetStop = false;

  const waitFor = async (jobId: string): Promise<JobView> => {
    for (;;) {
      const j = jobs.get(jobId);
      if (!j || j.status !== "running") return j ?? ({ status: "failed", message: "작업을 찾을 수 없습니다" } as JobView);
      await new Promise((r) => setTimeout(r, 1000));
    }
  };

  async function runFleet(run: FleetRun, who: { actor?: string; ip?: string }): Promise<void> {
    try {
      for (const host of run.hosts) {
        if (host.status === "skipped") continue;
        if (fleetStop) break;
        host.status = "running";
        let paseoFailed = false;
        for (const step of host.steps) {
          if (step.status === "skipped") continue;
          if (fleetStop) {
            step.status = "skipped";
            step.message = "멈춰서 하지 않았습니다";
            continue;
          }
          if (paseoFailed) {
            step.status = "skipped";
            step.message = "Paseo 업데이트가 안 돼서 건너뜁니다";
            continue;
          }
          step.status = "running";
          try {
            if (step.kind === "paseo") {
              const v = await updatePaseoOnHost(host.hostId, who.actor, who.ip);
              step.message = `v${v}로 올렸습니다`;
            } else {
              const job = await startToolJob({ hostId: host.hostId, tool: step.tool!, kind: "update", ip: who.ip, actor: who.actor });
              const done = await waitFor(job.id);
              if (done.status !== "succeeded") throw new Error(done.message ?? "업데이트하지 못했습니다");
              step.message = done.message ?? "올렸습니다";
            }
            step.status = "done";
          } catch (e) {
            step.status = "failed";
            step.message = (e as Error).message;
            if (step.kind === "paseo") paseoFailed = true;
          }
        }
        host.status = hostStatus(host.steps);
      }
    } finally {
      run.status = fleetStop ? "cancelled" : "done";
      run.finishedAt = new Date().toISOString();
      for (const h of run.hosts) if (h.status === "waiting" || h.status === "running") h.status = "skipped";
      recordAudit(audit, { action: "fleet.update.result", actor: who.actor, ip: who.ip, detail: { hosts: run.hosts.map((h) => ({ hostId: h.hostId, status: h.status })) } });
      // What the page shows is read again (new versions).
      void check(manager.hosts().filter((h) => h.status === "online").map((h) => h.id)).catch(() => undefined);
    }
  }

  app.get("/api/tools/fleet", async () => ({ run: fleet }));
  app.post("/api/tools/update-all", async (request) => {
    if (fleet?.status === "running") throw Object.assign(new Error("이미 모든 호스트를 업데이트하는 중입니다."), { statusCode: 409, code: "fleet_busy" });
    const { includeBusy } = z.object({ includeBusy: z.boolean().optional() }).parse(request.body ?? {});
    const v = await view();
    const plan = planFleet(
      v.hosts.map((h) => ({ hostId: h.hostId, label: h.label, online: h.online, paseo: h.paseo, tools: h.tools, running: h.running })),
      { includeBusy },
    );
    if (!plan.length) throw Object.assign(new Error("업데이트할 것이 없습니다."), { statusCode: 409, code: "nothing_to_update" });
    fleetStop = false;
    fleet = newRun(plan);
    const who = { actor: actorOf(request, auth), ip: request.ip };
    request.log.warn({ hosts: plan.length, ip: request.ip }, "update of every host started from the hub");
    recordAudit(audit, { action: "fleet.update", actor: who.actor, ip: who.ip, detail: { hosts: plan.map((h) => ({ hostId: h.hostId, steps: h.steps.map((s) => s.label) })), includeBusy: Boolean(includeBusy) } });
    void runFleet(fleet, who);
    return { run: fleet };
  });
  app.post("/api/tools/fleet/cancel", async () => {
    if (fleet?.status === "running") fleetStop = true;
    return { run: fleet };
  });

  app.post("/api/hosts/:hostId/tools/:tool/install", action("install"));
  app.post("/api/hosts/:hostId/tools/:tool/update", action("update"));
}
