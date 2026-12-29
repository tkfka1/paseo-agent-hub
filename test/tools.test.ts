import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, buildRows, installCommand, updateCommand, versionOf, type CheckResult } from "../server/tools.ts";
import { ToolJobs } from "../server/toolJobs.ts";
import { NpmLatest } from "../server/toolVersions.ts";
import { ensureProviderConfig, runScript, updateProviderAndWait } from "../server/hostOps.ts";
import { npmScript, versionScript } from "../server/routes/tools.ts";
import type { HostRef } from "../server/paseoShapes.ts";

const p = (provider: string, available: boolean, version: string | null = null, canUpdate = false) => ({ provider, available, version, canUpdate });

test("a version is found in whatever the tool prints", () => {
  assert.equal(versionOf("v2.4.2"), "2.4.2");
  assert.equal(versionOf("2.1.336 (Claude Code)"), "2.1.336");
  assert.equal(versionOf("codex-cli 0.174.0"), "0.174.0");
  assert.equal(versionOf("1.5.32-beta.1"), "1.5.32-beta.1");
  assert.equal(versionOf(null), null);
  assert.equal(versionOf("unknown"), null);
});

test("the commands that are run are fixed text with a package name from the catalog", () => {
  for (const t of TOOLS) {
    assert.match(t.npm, /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/, `${t.id}: a plain package name`);
    assert.equal(installCommand(t), `npm install -g ${t.npm}`);
    assert.equal(updateCommand(t), `npm install -g ${t.npm}@latest`);
  }
  assert.equal(new Set(TOOLS.map((t) => t.id)).size, TOOLS.length);
});

test("the rows of a host: the tools the hub knows first, what is missing can be installed, what is newer can be updated", () => {
  const checks = new Map<string, CheckResult>([["codex", { status: "available", versions: ["0.178.0"] }], ["claude", { status: "current" }]]);
  const rows = buildRows(
    [p("kiro", true), p("codex", true, "0.174.0", true), p("pi", false), p("claude", true, "2.1.348 (Claude Code)", true), p("qwen-code", true, "0.30.0"), p("grok", false)],
    checks,
    new Map([["@qwen-code/qwen-code", "0.30.3"]]),
    new Map(),
  );
  assert.deepEqual(rows.map((r) => r.id), ["claude", "codex", "pi", "qwen-code", "mcodex", "grok", "kiro"], "catalog order, then the rest by name; a wrapper the host does not report is still listed");
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([by.codex.update, by.codex.latest, by.codex.updateVia], ["available", "0.178.0", "daemon"], "the host's own check");
  assert.deepEqual([by.claude.update, by.claude.latest], ["current", "2.1.348"]);
  assert.deepEqual([by.pi.installed, by.pi.canInstall, by.pi.installLine], [false, true, "npm install -g @mariozechner/pi-coding-agent"]);
  assert.deepEqual([by["qwen-code"].update, by["qwen-code"].latest, by["qwen-code"].updateVia, by["qwen-code"].updateLine], ["available", "0.30.3", "npm", "npm install -g @qwen-code/qwen-code@latest"], "npm's newest when the host cannot say");
  assert.deepEqual([by.kiro.canInstall, by.kiro.updateVia, by.kiro.docs], [false, "native", null], "Kiro updates itself; the hub cannot install it");
  assert.deepEqual([by.grok.installed, by.grok.canInstall], [false, false]);
});

test("a newer version somewhere else does not make an unknown or newer one look old", () => {
  const rows = buildRows([p("opencode", true, "v2.4.2", false), p("claude", true, "2.1.336", true), p("codex", true, null, false)], new Map([["claude", { status: "error" }]]), new Map([["opencode-ai", "1.19.6"], ["@openai/codex", "0.178.0"]]), new Map());
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by.opencode.update, "current", "2.4.2 is not older than 1.19.6");
  assert.equal(by.claude.update, "unknown", "a failed check says nothing");
  assert.equal(by.codex.update, "unknown", "no version, no comparison");
});

test("one install or update at a time on a host; the job keeps what it printed and how it ended", async () => {
  const jobs = new ToolJobs();
  let finish!: (m?: string) => void, fail!: (e: Error) => void;
  const first = jobs.start({ hostId: "h1", tool: "codex", kind: "install", run: (out) => (out("줄 1"), new Promise((res, rej) => ((finish = res), (fail = rej)))) });
  assert.equal(first.status, "running");
  assert.equal(first.output, "줄 1");
  assert.throws(() => jobs.start({ hostId: "h1", tool: "claude", kind: "update", run: async () => {} }), (e: Error & { statusCode?: number }) => e.statusCode === 409 && /codex 설치가 진행 중/.test(e.message));
  // Another host is free.
  const other = jobs.start({ hostId: "h2", tool: "codex", kind: "update", run: async () => "됐습니다" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([other.status, other.message], ["succeeded", "됐습니다"]);
  finish("설치했습니다.");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([first.status, first.message, first.finishedAt !== null], ["succeeded", "설치했습니다.", true]);
  // Free again: a failure is kept with its reason.
  const failing = jobs.start({ hostId: "h1", tool: "claude", kind: "update", run: async () => { throw new Error("권한이 없습니다"); } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([failing.status, failing.message], ["failed", "권한이 없습니다"]);
  void fail;
  assert.deepEqual([...jobs.latestOf("h1").keys()].sort(), ["claude", "codex"]);
  assert.equal(jobs.latestOf("h1").get("claude")?.status, "failed");
  assert.equal(jobs.get(first.id)?.tool, "codex");
});

test("a job's output is its end, and old finished jobs are forgotten", async () => {
  let now = 1_000_000;
  const jobs = new ToolJobs(() => now);
  const j = jobs.start({ hostId: "h", tool: "codex", kind: "install", run: async (out) => void out("x".repeat(30_000) + "끝") });
  await new Promise((r) => setImmediate(r));
  assert.ok(j.output.length <= 12_002 && j.output.endsWith("끝") && j.output.startsWith("…"));
  now += 7 * 3_600_000;
  jobs.start({ hostId: "h", tool: "claude", kind: "update", run: async () => {} });
  assert.equal(jobs.get(j.id), undefined, "after 6 hours");
});

test("npm's newest version is remembered, a failure only briefly", async () => {
  let now = 0;
  const asked: string[] = [];
  let answer: unknown = { version: "0.178.0" };
  const npm = new NpmLatest(async (url) => { asked.push(url); if (answer instanceof Error) throw answer; return answer; }, () => now);
  assert.equal(await npm.get("@openai/codex"), "0.178.0");
  assert.equal(asked[0], "https://registry.npmjs.org/@openai%2Fcodex/latest", "a scoped name is encoded");
  assert.equal(await npm.get("@openai/codex"), "0.178.0");
  assert.equal(asked.length, 1, "remembered");
  assert.equal(npm.peek("@openai/codex"), "0.178.0");
  now += 16 * 60_000;
  answer = new Error("offline");
  assert.equal(await npm.get("@openai/codex"), null, "gone when it cannot be asked again");
  answer = { version: "0.179.0" };
  assert.equal(await npm.get("@openai/codex"), null, "a failure is remembered for a minute");
  now += 61_000;
  assert.equal(await npm.get("@openai/codex"), "0.179.0");
});

test("the install script looks for npm first and says so when it is missing, and prints the line it runs", () => {
  const sh = npmScript("npm install -g @openai/codex", false);
  assert.match(sh, /command -v npm/);
  assert.match(sh, /npm을 찾지 못했습니다/);
  assert.match(sh, /npm install -g @openai\/codex 2>&1/);
  assert.match(sh, /nvm\.sh/, "nvm's Node is looked for too");
  const ps = npmScript("npm install -g @openai/codex", true);
  assert.match(ps, /Get-Command npm/);
  assert.match(ps, /exit 127/);
});

/** A host whose terminal prints what the test says, one step per poll. */
function fakeHost(steps: string[][], isWindows = false) {
  const created: Array<{ command: string; args: string[] }> = [];
  let polls = 0;
  let killed = 0;
  const host = {
    isWindows,
    agents: new Map(),
    workspaces: new Map([["w1", { id: "w1", directory: "/srv" }]]),
    raw: {
      createTerminal: async (_cwd: string, _name: string, _shell: undefined, o: { command: string; args: string[] }) => (created.push({ command: o.command, args: o.args }), { terminal: { id: "t1" } }),
      captureTerminal: async () => ({ lines: steps[Math.min(polls++, steps.length - 1)] }),
      killTerminal: async () => void killed++,
    },
  } as unknown as HostRef;
  return { host, created, killed: () => killed };
}

test("a script on a host: output as it comes, the exit code from the marker, the terminal closed after", async () => {
  const { host, created, killed } = fakeHost([["$ npm install -g x"], ["$ npm install -g x", "added 1 package", "__HUB_M__:0"]]);
  const seen: string[] = [];
  const r = await runScript(host, "echo hi", { marker: "__HUB_M__", timeoutMs: 5000, pollMs: 1, onOutput: (t) => seen.push(t) });
  assert.deepEqual([r.code, r.output], [0, "$ npm install -g x\nadded 1 package"], "the marker line is not shown");
  assert.deepEqual(seen, ["$ npm install -g x", "$ npm install -g x\nadded 1 package"]);
  assert.equal(created[0].command, "sh");
  assert.match(created[0].args[1], /echo hi\necho "__HUB_M__:\$\?"\nsleep 300/);
  assert.equal(killed(), 1);
  const failed = await runScript(fakeHost([["npm ERR! EACCES", "__HUB_M__:243"]]).host, "x", { marker: "__HUB_M__", timeoutMs: 5000, pollMs: 1, onOutput: () => {} });
  assert.equal(failed.code, 243);
});

test("a script that waits for someone (a login) can be cancelled: it stops at once and the terminal is closed", async () => {
  const waiting = fakeHost([["Device auth login"]]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const r = await runScript(waiting.host, "login", { marker: "__HUB_C__", timeoutMs: 60_000, pollMs: 5, onOutput: () => {}, signal: stop.signal });
  assert.deepEqual([r.code, r.aborted], [null, true]);
  assert.equal(waiting.killed(), 1, "the terminal is closed");
});

test("on Windows the script runs in PowerShell, and a script that never ends is given up on", async () => {
  const win = fakeHost([["working"]], true);
  const r = await runScript(win.host, "npm install -g x", { marker: "__HUB_W__", timeoutMs: 20, pollMs: 5, onOutput: () => {} });
  assert.equal(r.code, null);
  assert.equal(win.created[0].command, "powershell.exe");
  assert.match(win.created[0].args[3], /npm install -g x; Write-Output "__HUB_W__:\$LASTEXITCODE"; Start-Sleep 300/);
  assert.equal(win.killed(), 1, "the terminal is closed even then");
});

test("the host's own updater is followed until it settles, and its failure message is the error", async () => {
  const snaps = [
    { update: { operation: { status: "running" }, output: [{ type: "stdout", text: "Updating…\n" }] } },
    { update: { operation: { status: "running" }, output: [{ type: "stdout", text: "Updating…\n" }, { type: "stdout", text: "50%\n" }] } },
    { update: { operation: { status: "succeeded", message: "Codex 0.178.0" }, output: [{ type: "stdout", text: "done\n" }] } },
  ];
  let i = 0;
  const started: string[] = [];
  const host = { raw: { updateProvider: async (p: string) => (started.push(p), { error: null }), observeProviderUpdates: () => ({ ready: Promise.resolve(snaps[Math.min(i++, snaps.length - 1)]), release: async () => {} }) } } as unknown as HostRef;
  const out: string[] = [];
  assert.equal(await updateProviderAndWait(host, "codex", { timeoutMs: 5000, pollMs: 1, onOutput: (t) => out.push(t) }), "Codex 0.178.0");
  assert.deepEqual(started, ["codex"], "started once, only followed after that");
  assert.deepEqual(out, ["Updating…\n", "Updating…\n50%\n", "done\n"]);
  const bad = { raw: { updateProvider: async () => ({ error: null }), observeProviderUpdates: () => ({ ready: Promise.resolve({ update: { operation: { status: "failed", message: "EACCES: permission denied" }, output: [] } }), release: async () => {} }) } } as unknown as HostRef;
  await assert.rejects(updateProviderAndWait(bad, "codex", { timeoutMs: 5000, pollMs: 1, onOutput: () => {} }), /EACCES/);
  const refused = { raw: { updateProvider: async () => ({ error: "Provider codex cannot update itself" }) } } as unknown as HostRef;
  await assert.rejects(updateProviderAndWait(refused, "codex", { timeoutMs: 5000, pollMs: 1, onOutput: () => {} }), /cannot update itself/);
});

test("a wrapper (mCodex) has its package's version, is updated with npm, and cannot be installed before its program", () => {
  const npm = new Map([["codex-multi-auth", "2.28.0"], ["@openai/codex", "0.178.0"]]);
  // The host reports mCodex with the program inside it (codex's version, codex's updater): neither is the package's.
  const rows = buildRows([p("codex", true, "0.178.0", true), p("mcodex", true, "0.178.0", true)], new Map([["mcodex", { status: "current" }]]), npm, new Map(), new Map([["mcodex", "2.27.1"]]));
  const m = rows.find((r) => r.id === "mcodex")!;
  assert.deepEqual([m.label, m.version, m.latest, m.update, m.updateVia], ["mCodex", "2.27.1", "2.28.0", "available", "npm"]);
  assert.equal(m.updateLine, "npm install -g codex-multi-auth@latest");
  const unknown = buildRows([p("codex", true, "0.178.0", true), p("mcodex", true, "0.178.0", true)], new Map(), npm, new Map()).find((r) => r.id === "mcodex")!;
  assert.deepEqual([unknown.version, unknown.update], [null, "unknown"], "the package's version is not guessed from the program inside");

  const fresh = buildRows([p("codex", true, "0.178.0", true)], new Map(), npm, new Map()).find((r) => r.id === "mcodex")!;
  assert.deepEqual([fresh.installed, fresh.canInstall, fresh.note, fresh.installLine], [false, true, null, "npm install -g codex-multi-auth"]);
  const noCodex = buildRows([p("codex", false)], new Map(), npm, new Map()).find((r) => r.id === "mcodex")!;
  assert.deepEqual([noCodex.canInstall, noCodex.note], [false, "Codex가 먼저 있어야 합니다"]);
});

test("the script that reads a package's version", () => {
  assert.equal(versionScript("codex-multi-auth --version", false), "codex-multi-auth --version 2>&1 | tail -n 1");
  assert.match(versionScript("codex-multi-auth --version", true), /Select-Object -Last 1/);
});

test("a provider is added to the host's configuration once, and left alone when it is there", async () => {
  const patches: unknown[] = [];
  const host = (providers: Record<string, unknown>) => ({ raw: { getDaemonConfig: async () => ({ config: { providers } }), patchDaemonConfig: async (p: unknown) => void patches.push(p) } }) as never;
  const cfg = { extends: "codex", command: ["mcodex"] };
  assert.equal(await ensureProviderConfig(host({}), "mcodex", cfg), true);
  assert.deepEqual(patches, [{ providers: { mcodex: cfg } }]);
  assert.equal(await ensureProviderConfig(host({ mcodex: { command: ["x"] } }), "mcodex", cfg), false);
  assert.equal(patches.length, 1, "what the user set up is not overwritten");
});

test("mcodex: its accounts and which need signing in again, the login line, and the link and code it prints", async () => {
  const { parseMcodexStatus, parseMcodexPaused, mcodexPauseScript, mcodexLoginScript } = await import("../server/routes/tools.ts");
  const { deviceLogin } = await import("../web/mcodexLogin.ts");
  const out = `noise before\n${JSON.stringify({ accounts: [
    { index: 0, label: "Account 1 (Token account [id:3ccf0f], am***@***.com, id:3ccf0f)", enabled: true, current: false, reason: "token-invalid — re-login needed", subscription: { planLabel: "Plus", automaticBlock: "sign-in required" } },
    { index: 1, label: "Account 2 (Token account [id:1c3099], li***@***.cc, id:1c3099)", enabled: true, current: true, reason: null, subscription: { planType: "plus" } },
  ] })}\n`;
  const accounts = parseMcodexStatus(out);
  assert.deepEqual(accounts.map((a) => [a.number, a.label, a.needsLogin, a.current, a.plan]), [
    [1, "Account 1 (am***@***.com)", true, false, "Plus"],
    [2, "Account 2 (li***@***.cc)", false, true, "plus"],
  ]);
  assert.throws(() => parseMcodexStatus("command not found"), /읽지 못했습니다/);
  // Turned off from the hub: `account policy list --json` says which (1-based), and `account pause N` does it.
  const paused = parseMcodexPaused(JSON.stringify({ command: "account policy list", accounts: [{ index: 1, paused: false }, { index: 2, paused: true }] }));
  assert.deepEqual([...paused], [2]);
  assert.equal(parseMcodexPaused("not json").size, 0, "an older version without policies: nothing is off");
  assert.deepEqual(parseMcodexStatus(out, paused).map((a) => a.paused), [false, true]);
  assert.equal(mcodexPauseScript(2, true), "codex-multi-auth account pause 2");
  assert.equal(mcodexPauseScript(2, false), "codex-multi-auth account unpause 2");
  assert.equal(mcodexLoginScript(2, false), "CODEX_TUI=1 codex-multi-auth login --device-auth --account 2 2>&1");
  assert.equal(mcodexLoginScript(1, true), "$env:CODEX_TUI='1'; codex-multi-auth login --device-auth --account 1");
  assert.equal(deviceLogin("$ CODEX_TUI=1 codex-multi-auth login\nDevice auth login\n"), null, "nothing until both are printed");
  assert.deepEqual(deviceLogin("Device auth login\n\x1b[1mOpen: https://auth.openai.com/codex/device\x1b[0m\nCode: ABCD-1234\nThis code expires in 15m."), { url: "https://auth.openai.com/codex/device", code: "ABCD-1234" });
});

test("a tool that is installed and has a login command can be signed in from the hub", () => {
  const rows = buildRows([p("claude", true, "2.1.357", true), p("codex", false), p("kiro", true), p("muse", true), p("mcodex", true)], new Map(), new Map(), new Map());
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([by.claude.canLogin, by.codex.canLogin, by.kiro.canLogin, by.muse.canLogin], [true, false, true, false], "installed + a login command in logins.ts");
  assert.equal(by.mcodex.canLogin, false, "mCodex has its own: the accounts");
});

test("update of every host: Paseo first, then the tools that have a newer version; offline hosts and hosts with nothing to do are left out", async () => {
  const { planFleet, hostStatus } = await import("../server/fleet.ts");
  const tool = (id: string, update: "available" | "current" | "unknown", via: "daemon" | "npm" | null = "daemon") => ({ id, label: id.toUpperCase(), version: "1.0", latest: "2.0", update, updateVia: via });
  const hosts = [
    { hostId: "a", label: "A", online: true, running: 0, paseo: { version: "0.20.2", latest: "0.22.4", behind: true }, tools: [tool("claude", "available"), tool("codex", "current"), tool("kiro", "available", null), tool("qwen-code", "available", "npm")] },
    { hostId: "b", label: "B", online: true, running: 2, paseo: { version: "0.21.4", latest: "0.22.4", behind: true }, tools: [tool("claude", "current")] },
    { hostId: "c", label: "C", online: false, running: 0, paseo: null, tools: [] },
    { hostId: "d", label: "D", online: true, running: 0, paseo: { version: "0.22.4", latest: "0.22.4", behind: false }, tools: [tool("claude", "current")] },
  ];
  const plan = planFleet(hosts);
  assert.deepEqual(plan.map((h) => h.hostId), ["a", "b"], "offline and up-to-date hosts are left out");
  assert.deepEqual(plan[0].steps.map((s) => [s.kind, s.label, s.status]), [["paseo", "Paseo", "waiting"], ["tool", "CLAUDE", "waiting"], ["tool", "QWEN-CODE", "waiting"]], "Paseo first; no tool the hub cannot update");
  assert.equal(plan[0].steps[0].change, "0.20.2 → 0.22.4");
  // Agents running: updating Paseo would stop them, so it waits for the user to say so.
  assert.deepEqual([plan[1].status, plan[1].steps[0].status], ["skipped", "skipped"]);
  assert.match(plan[1].steps[0].message!, /2개/);
  assert.equal(planFleet(hosts, { includeBusy: true })[1].steps[0].status, "waiting");
  assert.equal(hostStatus([{ status: "done" }, { status: "failed" }] as never), "failed");
  assert.equal(hostStatus([{ status: "done" }, { status: "skipped" }] as never), "done");
  assert.equal(hostStatus([{ status: "skipped" }] as never), "skipped");
});

test("the update history: only what ended, with names for hosts and tools, newest first", async () => {
  const { toolHistory } = await import("../web/toolHistory.ts");
  const hosts = new Map([["h1", "서버1"]]);
  const tools = new Map([["claude", "Claude Code"]]);
  const rows = toolHistory(
    [
      { id: "1", at: "2026-12-24T03:00:00Z", action: "tool.update", detail: { hostId: "h1", tool: "claude" } },
      { id: "2", at: "2026-12-24T03:02:00Z", action: "tool.update.result", detail: { hostId: "h1", tool: "claude", status: "failed", message: "npm ERR!\n permission denied" } },
      { id: "3", at: "2026-12-23T10:00:00Z", action: "host.update-daemon.result", detail: { hostId: "h1", status: "succeeded", from: "0.20.2", to: "0.22.4" } },
      { id: "4", at: "2026-12-23T09:00:00Z", action: "backup.run", detail: {} },
    ],
    hosts,
    tools,
  );
  assert.deepEqual(rows.map((r) => [r.what, r.ok, r.result]), [
    ["서버1 · Claude Code 업데이트", false, "실패 · npm ERR! permission denied"],
    ["서버1 · Paseo 업데이트", true, "성공 · 0.20.2 → 0.22.4"],
  ]);
});

test("a model another host has and this one lacks: what to update (Paseo, the tool, or both)", async () => {
  const { modelHints } = await import("../web/modelHints.ts");
  const m = (...ids: string[]) => ids.map((id) => ({ id, label: id.toUpperCase() }));
  const models = (...ids: string[]) => ({ claude: m(...ids) });
  const hosts = [
    { hostId: "new", label: "new", paseo: "0.22.4", tools: { claude: "2.1.357" }, models: models("opus-5-6", "opus-5-5") },
    { hostId: "oldPaseo", label: "oldPaseo", paseo: "0.21.4", tools: { claude: "2.1.357" }, models: models("opus-5-5") },
    { hostId: "oldBoth", label: "oldBoth", paseo: "0.22.4", tools: { claude: "2.1.337" }, models: models("opus-5-5") },
    { hostId: "oldTool", label: "oldTool", paseo: "0.20.2", tools: { claude: "2.1.337" }, models: models("opus-5-5") },
  ];
  const hints = Object.fromEntries(modelHints(hosts).map((h) => [h.hostId, h]));
  assert.equal(hints.new, undefined, "the host with everything has nothing to update");
  assert.deepEqual([hints.oldPaseo.missing.map((x) => x.id), hints.oldPaseo.paseo, hints.oldPaseo.tool], [["opus-5-6"], "0.22.4", null], "Paseo is what is old");
  assert.deepEqual([hints.oldBoth.paseo, hints.oldBoth.tool], [null, "2.1.357"], "the tool is what is old");
  assert.deepEqual([hints.oldTool.paseo, hints.oldTool.tool], ["0.22.4", "2.1.357"], "both");
  assert.deepEqual(modelHints([hosts[0]]), [], "one host: nothing to compare with");
  // A list that differs between hosts on its own (OpenCode's free models): both are new, so nothing is said.
  const same = [
    { hostId: "x", label: "x", paseo: "0.22.4", tools: { opencode: "2.4.2" }, models: { opencode: m("free-a", "free-b") } },
    { hostId: "y", label: "y", paseo: "0.22.4", tools: { opencode: "2.4.2" }, models: { opencode: m("free-c") } },
  ];
  assert.deepEqual(modelHints(same), [], "no update would explain it: no hint");
});

test("deleting an mcodex account: one fixed program with the number and e-mail as plain arguments, and its one result line", async () => {
  const { deleteLine, parseDeleteOutput, DELETE_PROGRAM } = await import("../server/mcodexDelete.ts");
  const line = deleteLine(2, "li***@***.cc'; rm -rf /; '", false);
  assert.match(line, /^echo '[A-Za-z0-9+/=]+' \| base64 -d \| node --input-type=module - 2 '[A-Za-z0-9@._+*-]*'$/, "nothing from the page reaches the shell except the number and a cleaned e-mail");
  assert.ok(!line.includes("rm -rf"), "the e-mail is cleaned of everything but what an address has");
  assert.match(deleteLine(1, "a@b.c", true), /^\[Text\.Encoding\]::UTF8\.GetString\(\[Convert\]::FromBase64String\('[A-Za-z0-9+/=]+'\)\) \| node --input-type=module - 1 'a@b\.c'$/);
  assert.match(DELETE_PROGRAM, /handleManageAction/, "it uses mcodex's own delete");
  assert.deepEqual(parseDeleteOutput("noise\n__MCODEX_DELETE__{\"ok\":true,\"deleted\":2,\"left\":1,\"backup\":\"/x.bak\"}\n"), { ok: true, deleted: 2, left: 1, backup: "/x.bak" });
  assert.deepEqual(parseDeleteOutput('__MCODEX_DELETE__{"ok":false,"error":"다릅니다"}'), { ok: false, error: "다릅니다" });
  assert.equal(parseDeleteOutput("node: command not found").ok, false);
});

test("Kiro and Grok say themselves whether there is a newer version", async () => {
  const { parseGrokCheck, parseKiroCheck, nativeOf } = await import("../server/nativeTools.ts");
  assert.deepEqual(parseGrokCheck('{"currentVersion":"1.0.116","latestVersion":"1.0.122","updateAvailable":true,"installer":"internal","channel":"stable","autoUpdate":true,"error":null}'), { version: "1.0.116", latest: "1.0.122", available: true });
  assert.deepEqual(parseGrokCheck('{"currentVersion":"1.0.122","latestVersion":"1.0.122","updateAvailable":false,"error":null}'), { version: "1.0.122", latest: "1.0.122", available: false });
  assert.deepEqual(parseGrokCheck('{"currentVersion":"1.0.116","latestVersion":null,"updateAvailable":false,"error":"network"}'), { version: "1.0.116", latest: null, available: null }, "an error is not \"up to date\"");
  assert.deepEqual(parseGrokCheck("not json"), { version: null, latest: null, available: null });
  assert.deepEqual(parseKiroCheck("Checking for updates...\nYou are on the current version (3.14.0)\n"), { version: "3.14.0", latest: "3.14.0", available: false });
  assert.deepEqual(parseKiroCheck("Checking for updates...\nA new version is available: 3.15.2 (current 3.14.0)\n"), { version: "3.14.0", latest: "3.15.2", available: true });
  assert.deepEqual(parseKiroCheck("Checking for updates...\nsomething unexpected"), { version: null, latest: null, available: null }, "what it does not understand is not \"up to date\"");
  assert.deepEqual([nativeOf("grok")?.check, nativeOf("kiro")?.update, nativeOf("muse")], ["grok update --check --json", "kiro-cli update", undefined]);
});

test("Kiro and Grok rows: the tool's own answer decides the update, and it updates itself", () => {
  const checks = new Map([["grok", { version: "1.0.116", latest: "1.0.122", available: true }], ["kiro", { version: "3.14.0", latest: "3.14.0", available: false }]]);
  const rows = buildRows([p("grok", true, null, false), p("kiro", true, null, false), p("claude", true, "2.1.357", true)], new Map(), new Map(), new Map(), new Map(), checks);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([by.grok.version, by.grok.latest, by.grok.update, by.grok.updateVia, by.grok.updateLine], ["1.0.116", "1.0.122", "available", "native", "grok update"]);
  assert.deepEqual([by.kiro.version, by.kiro.update, by.kiro.updateVia], ["3.14.0", "current", "native"]);
  // Not asked yet (or no answer): no claim either way, as before.
  const none = buildRows([p("grok", true)], new Map(), new Map(), new Map()).find((r) => r.id === "grok")!;
  assert.deepEqual([none.update, none.latest], ["unknown", null]);
});
