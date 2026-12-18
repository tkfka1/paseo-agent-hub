import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoApprover, type AutoRule } from "../server/autoapprove.ts";
import type { AgentView } from "../server/views.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";
import { faultyStorage } from "./faultStorage.ts";

const request = (id: string, name = "Read") => ({ id, kind: "tool", name, input: { file_path: "/tmp/a" } });
const agent = (id: string, permissions: unknown[], extra: Partial<AgentView> = {}) =>
  ({ id, hostId: "h1", title: `Agent ${id}`, status: "idle", pendingPermissions: permissions, archivedAt: null, ...extra }) as unknown as AgentView;

function harness(storage: Storage, boardsData = { groups: [], assign: {} } as any) {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const approved: Array<{ agentId: string; requestId: string; response: unknown }> = [];
  const agents: AgentView[] = [];
  const boards = { get: () => boardsData };
  const manager = {
    on: (event: string, fn: (payload: any) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    agents: () => agents,
    api: () => ({
      agents: {
        ref: (agentId: string) => ({
          respondToPermission: async (body: { requestId: string; response: unknown }) => {
            approved.push({ agentId, requestId: body.requestId, response: body.response });
          },
        }),
      },
    }),
  };
  const warnings: string[] = [];
  const app = new AutoApprover(storage, manager as any, boards as any, (msg) => warnings.push(msg));
  const emitAgent = (value: AgentView) => (listeners.get("agent") ?? []).forEach((fn) => fn(value));
  const emitBoard = () => (listeners.get("boards") ?? []).forEach((fn) => fn(boardsData));
  return { app, agents, approved, warnings, boardsData, emitAgent, emitBoard };
}

const flush = () => new Promise((r) => setImmediate(r));

const storedRule = (patch: Partial<AutoRule> = {}): AutoRule => ({
  id: "stored",
  enabled: true,
  scope: { type: "all" },
  tool: "Read",
  createdAt: "2026-12-17T00:00:00.000Z",
  ...patch,
});

test("rules validate shell prefixes, normalize whitespace and persist changes", async () => {
  const storage = memoryStorage();
  const h = harness(storage);
  await h.app.start();
  const bash = await h.app.add({ scope: { type: "all" }, tool: " Bash ", commandPrefix: "  npm   test  " });
  assert.equal(bash.tool, "Bash");
  assert.equal(bash.commandPrefix, "npm test");
  assert.equal(bash.enabled, true);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash" }), /명령 접두어/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test && rm -rf /" }), /같은 기호/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test\nrm -rf /" }), /같은 기호/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "touch /tmp/x/../" }), /\.\. 경로/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "   " }), /명령 접두어/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Read", commandPrefix: "cat" }), /셸 도구/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "" }), /규칙 형식/);
  await assert.rejects(h.app.add(null as never), /규칙 형식/);

  for (const name of ["sh", "zsh", "fish", "powershell", "pwsh", "cmd", "run_command", "execute"]) {
    const added = await h.app.add({ scope: { type: "all" }, tool: name, commandPrefix: "npm test" });
    assert.equal(added.commandPrefix, "npm test");
  }
  assert.equal((await storage.get<AutoRule[]>("autoApprove"))?.length, 9);
  await h.app.update(bash.id, { enabled: false });
  assert.equal(h.app.list().rules.find((r) => r.id === bash.id)?.enabled, false);
  assert.equal((await storage.get<AutoRule[]>("autoApprove"))?.find((r) => r.id === bash.id)?.enabled, false);
  await assert.rejects(h.app.update("missing", { enabled: true }), /규칙이 없습니다/);
  await assert.rejects(h.app.update(bash.id, { enabled: "yes" as never }), /규칙 수정 형식/);
  await h.app.remove(bash.id);
  assert.equal((await storage.get<AutoRule[]>("autoApprove"))?.some((r) => r.id === bash.id), false);
  const countBefore = h.app.list().rules.length;
  await h.app.remove("missing");
  assert.equal(h.app.list().rules.length, countBefore);
});

test("list returns deep copies of scopes and rule mutations are serialized", async () => {
  const storage = memoryStorage();
  const h = harness(storage, { groups: [{ id: "g1" }], assign: {} });
  await h.app.start();
  await h.app.add({ scope: { type: "group", id: "g1" }, tool: "Read" });
  const listed = h.app.list();
  listed.rules[0].tool = "Write";
  (listed.rules[0].scope as { id: string }).id = "changed";
  const again = h.app.list();
  assert.equal(again.rules[0].tool, "Read");
  assert.deepEqual(again.rules[0].scope, { type: "group", id: "g1" });

  const other = harness(memoryStorage());
  await other.app.start();
  await Promise.all([
    other.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test" }),
    other.app.add({ scope: { type: "all" }, tool: "Read" }),
    other.app.add({ scope: { type: "all" }, tool: "Write" }),
  ]);
  assert.equal(other.app.list().rules.length, 3, "concurrent adds do not lose one another");
  assert.equal((await (other.app as unknown as { storage: Storage }).storage.get<AutoRule[]>("autoApprove"))?.length, 3);
});

test("rule mutations do not change memory when persistence fails", async () => {
  const inner = memoryStorage();
  let fail = false;
  const storage = faultyStorage(inner, { set: (key) => fail && key === "autoApprove" });
  const h = harness(storage);
  await h.app.start();

  fail = true;
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Read" }), /injected set failure/);
  assert.equal(h.app.list().rules.length, 0);
  assert.equal(await inner.get("autoApprove"), undefined);

  fail = false;
  const added = await h.app.add({ scope: { type: "all" }, tool: "Read" });
  assert.equal(h.app.list().rules.length, 1);

  fail = true;
  await assert.rejects(h.app.update(added.id, { enabled: false }), /injected set failure/);
  assert.equal(h.app.list().rules[0].enabled, true, "failed update does not disable the in-memory rule");
  assert.equal((await inner.get<AutoRule[]>("autoApprove"))?.[0].enabled, true);

  await assert.rejects(h.app.remove(added.id), /injected set failure/);
  assert.equal(h.app.list().rules.length, 1, "failed remove does not delete the in-memory rule");
  assert.equal((await inner.get<AutoRule[]>("autoApprove"))?.length, 1);

  fail = false;
  await h.app.update(added.id, { enabled: false });
  assert.equal(h.app.list().rules[0].enabled, false);
  await h.app.remove(added.id);
  assert.equal(h.app.list().rules.length, 0);
  assert.deepEqual(await inner.get("autoApprove"), []);
});

test("rule mutations commit memory and disk together when persistence reports a committed write failure", async () => {
  const inner = memoryStorage();
  const storage: Storage = {
    kind: "committed-faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      await inner.set(key, value);
      if (key === "autoApprove") throw Object.assign(new Error("directory sync failed"), { committed: true });
    },
  };
  const h = harness(storage);
  await h.app.start();

  const added = await h.app.add({ scope: { type: "all" }, tool: "Read" });
  assert.deepEqual(h.app.list().rules.map((r) => r.id), [added.id]);
  assert.deepEqual((await inner.get<AutoRule[]>("autoApprove"))?.map((r) => r.id), [added.id]);

  await h.app.update(added.id, { enabled: false });
  assert.equal(h.app.list().rules[0].enabled, false);
  assert.equal((await inner.get<AutoRule[]>("autoApprove"))?.[0].enabled, false);

  await h.app.remove(added.id);
  assert.deepEqual(h.app.list().rules, []);
  assert.deepEqual(await inner.get<AutoRule[]>("autoApprove"), []);
  assert.ok(h.warnings.filter((w) => /committed/.test(w)).length >= 3);
});

test("an approved request writes a log entry with the rule, agent, tool and summary", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [storedRule()]);
  const h = harness(storage);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.approved.length, 1);
  assert.deepEqual(h.approved[0], { agentId: "a1", requestId: "p1", response: { behavior: "allow" } });
  const entry = h.app.list().log[0];
  assert.equal(entry.ruleId, "stored");
  assert.equal(entry.hostId, "h1");
  assert.equal(entry.agentId, "a1");
  assert.equal(entry.agentTitle, "Agent a1");
  assert.equal(entry.tool, "Read");
  assert.equal(entry.summary, "/tmp/a");
  assert.ok(!Number.isNaN(Date.parse(entry.at)));
});

test("the approval log keeps only the newest 200 entries in order", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [storedRule()]);
  const h = harness(storage);
  h.agents.push(agent("a1", Array.from({ length: 205 }, (_, i) => ({ ...request(`p${i}`), input: { file_path: `/tmp/p${i}` } }))));
  await h.app.start();
  await flush();
  assert.equal(h.approved.length, 205);
  const log = h.app.list().log;
  assert.equal(log.length, 200, "capped at 200");
  assert.equal(log[0].summary, "/tmp/p204", "newest first");
  assert.equal(log[199].summary, "/tmp/p5", "oldest five were dropped");
  const stored = await storage.get<Array<{ summary: string }>>("autoApproveLog");
  assert.equal(stored?.length, 200);
  assert.equal(stored?.[0].summary, "/tmp/p5", "stored oldest-first");
  assert.equal(stored?.[199].summary, "/tmp/p204");
});

test("agent and group scopes only approve agents inside them, including workspace and parent mappings", async () => {
  const storage = memoryStorage();
  const boardsData = {
    groups: [{ id: "g-ws" }, { id: "g-parent" }],
    assign: { "h1:w:ws1": "g-ws", "h1:a:p1": "g-parent" } as Record<string, string>,
  };
  const h = harness(storage, boardsData);
  const a = agent("a1", [request("p1")]);
  const parent = agent("p1", [], { parentAgentId: "gp" });
  const child = agent("c1", [request("p2")], { parentAgentId: "p1" });
  const other = agent("a2", [request("p3")]);
  const inWs = agent("w1", [request("p4")], { workspaceId: "ws1" });
  const out = { ...other, id: "a3" };
  h.agents.push(a, parent, child, other, inWs, out);

  await h.app.start();
  await h.app.add({ scope: { type: "agent", hostId: "h1", agentId: "a1" }, tool: "Read" });
  await h.app.add({ scope: { type: "group", id: "g-ws" }, tool: "Read" });
  await h.app.add({ scope: { type: "group", id: "g-parent" }, tool: "Read" });
  await flush();

  const approvedIds = h.approved.map((x) => `${x.agentId}:${x.requestId}`).sort();
  assert.deepEqual(approvedIds, ["a1:p1", "c1:p2", "w1:p4"], "only scoped agents are approved; unrelated agents wait for a person");
});

test("scope rules honor host isolation, archived agents, cycles and parent depth limits", async () => {
  // Host and agent id both must match.
  const hostStorage = memoryStorage();
  const hostHarness = harness(hostStorage);
  hostHarness.agents.push(agent("a1", [request("p1")]));
  await hostHarness.app.start();
  await hostHarness.app.add({ scope: { type: "agent", hostId: "h2", agentId: "a1" }, tool: "Read" });
  await hostHarness.app.add({ scope: { type: "agent", hostId: "h1", agentId: "a1" }, tool: "Write" });
  await flush();
  assert.equal(hostHarness.approved.length, 0, "wrong host/tool scope does not approve");

  // Archived agents wait; unarchiving rechecks them.
  const archiveStorage = memoryStorage();
  await archiveStorage.set("autoApprove", [storedRule()]);
  const archived = agent("a2", [request("p2")], { archivedAt: "2026-12-17T00:00:00.000Z" });
  const archive = harness(archiveStorage);
  archive.agents.push(archived);
  await archive.app.start();
  await flush();
  assert.equal(archive.approved.length, 0);
  archive.emitAgent(agent("a2", [request("p2")], { archivedAt: null }));
  await flush();
  assert.equal(archive.approved.length, 1);

  // A parent cycle terminates, and the group mapping on either side still resolves.
  const cycleBoards = { groups: [{ id: "g1" }], assign: {} as Record<string, string> };
  const cycleStorage = memoryStorage();
  const cycle = harness(cycleStorage, cycleBoards);
  const left = agent("left", [request("pl")], { parentAgentId: "right" });
  const right = agent("right", [request("pr")], { parentAgentId: "left" });
  cycle.agents.push(left, right);
  await cycle.app.start();
  await cycle.app.add({ scope: { type: "group", id: "g1" }, tool: "Read" });
  await flush();
  assert.equal(cycle.approved.length, 0);
  cycleBoards.assign["h1:a:right"] = "g1";
  cycle.emitAgent(left);
  cycle.emitAgent(right);
  await flush();
  assert.deepEqual(cycle.approved.map((x) => x.agentId).sort(), ["left", "right"]);

  // Parent lookup stops at depth 5.
  const depthBoards = { groups: [{ id: "g1" }], assign: {} as Record<string, string> };
  const depthStorage = memoryStorage();
  const depth = harness(depthStorage, depthBoards);
  const chain: AgentView[] = [];
  for (let i = 0; i < 7; i++) chain.push(agent(`d${i}`, i === 0 ? [request("pd0")] : [], i < 6 ? { parentAgentId: `d${i + 1}` } : {}));
  depth.agents.push(...chain);
  await depth.app.start();
  await depth.app.add({ scope: { type: "group", id: "g1" }, tool: "Read" });
  depthBoards.assign["h1:a:d6"] = "g1";
  depth.emitAgent(chain[0]);
  await flush();
  assert.equal(depth.approved.length, 0, "a mapping six parents away is beyond the depth limit");
  depthBoards.assign["h1:a:d5"] = "g1";
  depth.emitAgent(chain[0]);
  await flush();
  assert.equal(depth.approved.length, 1, "a mapping within the depth limit matches");
});

test("enabling a rule rechecks pending requests", async () => {
  const storage = memoryStorage();
  const h = harness(storage);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  const rule = await h.app.add({ scope: { type: "all" }, tool: "Read", enabled: false });
  await flush();
  assert.equal(h.approved.length, 0);
  await h.app.update(rule.id, { enabled: true });
  await flush();
  assert.equal(h.approved.length, 1);
});

test("board assignment changes recheck pending group-scoped requests", async () => {
  const storage = memoryStorage();
  const boardsData = { groups: [{ id: "g1" }], assign: {} as Record<string, string> };
  const h = harness(storage, boardsData);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await h.app.add({ scope: { type: "group", id: "g1" }, tool: "Read" });
  await flush();
  assert.equal(h.approved.length, 0);
  boardsData.assign["h1:a:a1"] = "g1";
  h.emitBoard();
  await flush();
  assert.equal(h.approved.length, 1);
});

test("malformed persisted rules and logs are reported individually while valid records are kept", async () => {
  const storage = memoryStorage();
  const validLog = { at: "2026-12-17T00:00:00.000Z", ruleId: "stored", hostId: "h1", agentId: "a1", agentTitle: null, tool: "Read", summary: "/tmp/a" };
  await storage.set("autoApprove", [
    storedRule(),
    storedRule({ id: "stored" }),
    null,
    { id: "no-scope", enabled: true, tool: "Read", createdAt: "x" },
    storedRule({ id: "shell-no-prefix", tool: "Bash" }),
    storedRule({ id: "non-shell-prefix", tool: "Read", commandPrefix: "cat" }),
    storedRule({ id: "unsafe-prefix", tool: "Bash", commandPrefix: "npm test; rm" }),
    storedRule({ id: "traversal", tool: "Bash", commandPrefix: "/tmp/../" }),
    storedRule({ id: "wrong-type", enabled: "yes" as never }),
  ]);
  await storage.set("autoApproveLog", [validLog, null, { at: "missing fields" }, { ...validLog, summary: 42 }]);
  const h = harness(storage);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await flush();
  const rules = h.app.list().rules;
  assert.equal(rules.length, 1);
  assert.equal(rules[0].id, "stored");
  assert.equal(h.app.list().log.length, 2, "the stored log entry plus the new approval");
  assert.equal(h.warnings.filter((w) => /rule ignored/.test(w)).length, 8);
  assert.equal(h.warnings.filter((w) => /log entry ignored/.test(w)).length, 3);
  assert.equal(h.approved.length, 1, "the valid stored rule still works after dropping corrupt ones");
});

test("AutoApprover sanitizes imported legacy backup rules, normalizing valid prefixes and dropping policy-invalid records with warnings", async () => {
  const { exportBackup, importBackup } = await import("../server/backup.ts");
  const legacy = [
    storedRule({ id: "unsafe", tool: "Bash", commandPrefix: 'grep -E "^foo"' }),
    storedRule({ id: "traversal", tool: "Bash", commandPrefix: "ls ../foo" }),
    storedRule({ id: "new-shell", tool: "sh" }),
    storedRule({ id: "read-prefix", tool: "Read", commandPrefix: "cat" }),
    storedRule({ id: "spaced", tool: "Bash", commandPrefix: "  npm   test  " }),
    storedRule({ id: "dup", tool: "Read" }),
    storedRule({ id: "dup", tool: "Write" }),
  ];
  const source = memoryStorage();
  await source.set("autoApprove", legacy);
  const backup = await exportBackup(source);
  const restored = memoryStorage();
  await importBackup(restored, JSON.parse(JSON.stringify(backup)));

  const h = harness(restored);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await flush();
  const rules = h.app.list().rules;
  // "sh" without a prefix was a valid rule before it counted as shell: it is kept (see OLD_SHELL_TOOLS).
  assert.deepEqual(rules.map((r) => r.id), ["new-shell", "spaced", "dup"]);
  assert.equal(rules[1].commandPrefix, "npm test", "valid legacy prefix is normalized");
  assert.equal(rules[2].tool, "Read", "first duplicate id wins");
  assert.equal(h.warnings.filter((w) => /rule ignored/.test(w)).length, 4);
  assert.equal(h.approved.length, 1, "the surviving valid legacy rule is active");
});

test("non-array persisted rules/logs warn and fall back to empty state without crashing", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", { broken: true });
  await storage.set("autoApproveLog", "not-an-array");
  const h = harness(storage);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await h.emitAgent(agent("a1", [request("p1")]));
  await flush();
  assert.equal(h.app.list().rules.length, 0);
  assert.equal(h.app.list().log.length, 0);
  assert.equal(h.approved.length, 0);
  assert.equal(h.warnings.filter((w) => /not an array/.test(w)).length, 2);
});

test("a stored rule from before \"execute\" counted as shell keeps approving it; a new one still needs a prefix", async () => {
  const { ruleMatches } = await import("../server/autoapprove.ts");
  const storage = memoryStorage();
  await storage.set("autoApprove", [storedRule({ id: "old", tool: "execute" })]);
  const h = harness(storage);
  await h.app.start();
  await flush();
  const [old] = h.app.list().rules;
  assert.equal(old?.id, "old", "the old rule is loaded, not dropped");
  const req = { id: "x", kind: "tool", name: "execute", input: { command: "ls -la" } } as never;
  assert.equal(ruleMatches(old, req), true, "and approves the tool as before");
  assert.equal(ruleMatches({ ...old }, req), false, "the same rule made now does not");
  await assert.rejects(() => h.app.add({ scope: { type: "all" }, tool: "execute" } as never), /접두어/);
});

test("Kiro's shell requests (\"Running: <command>\", command in detail.input) match execute prefix rules, and nothing broader", async () => {
  const { ruleMatches } = await import("../server/autoapprove.ts");
  const kiro = (command: string) => ({ id: "k", kind: "tool", name: `Running: ${command}`, detail: { type: "unknown", input: { command } } }) as never;
  const rule = (over: Record<string, unknown>) => ({ id: "r", enabled: true, scope: { type: "all" }, tool: "execute", createdAt: "2026-12-18T00:00:00.000Z", ...over }) as never;
  assert.equal(ruleMatches(rule({ commandPrefix: "git status" }), kiro("git status --short")), true);
  assert.equal(ruleMatches(rule({ commandPrefix: "git status" }), kiro("git push")), false);
  assert.equal(ruleMatches(rule({ commandPrefix: "git status" }), kiro("git status; rm -rf /")), false, "chained commands never match");
  assert.equal(ruleMatches(rule({}), kiro("git status")), false, "a rule without a prefix does not approve every command");
  // The MCP tools Kiro names the same way carry no command and keep their own name.
  const mcp = { id: "m", kind: "tool", name: "Running: @paseo/list_agents", detail: { type: "unknown", input: {} } } as never;
  assert.equal(ruleMatches(rule({ tool: "Running: @paseo/list_agents" }), mcp), true);
});
