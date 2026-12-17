import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoApprover, type AutoRule } from "../server/autoapprove.ts";
import type { AgentView } from "../server/views.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";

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
  return { app, agents, approved, warnings, boardsData };
}

const flush = () => new Promise((r) => setImmediate(r));

test("rules validate shell prefixes, normalize whitespace and persist changes", async () => {
  const storage = memoryStorage();
  const h = harness(storage);
  await h.app.start();
  const bash = await h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "  npm   test  " });
  assert.equal(bash.commandPrefix, "npm test");
  assert.equal(bash.enabled, true);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash" }), /명령 접두어/);
  await assert.rejects(h.app.add({ scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test && rm -rf /" }), /같은 기호/);
  assert.equal((await storage.get<AutoRule[]>("autoApprove"))?.length, 1);
  await h.app.update(bash.id, { enabled: false });
  assert.equal(h.app.list().rules[0].enabled, false);
  await assert.rejects(h.app.update("missing", { enabled: true }), /규칙이 없습니다/);
  await h.app.remove(bash.id);
  assert.deepEqual(await storage.get<AutoRule[]>("autoApprove"), []);
});

test("an approved request writes a log entry with the rule, agent, tool and summary", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [{ id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "" }]);
  const h = harness(storage);
  h.agents.push(agent("a1", [request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.approved.length, 1);
  assert.deepEqual(h.approved[0], { agentId: "a1", requestId: "p1", response: { behavior: "allow" } });
  const entry = h.app.list().log[0];
  assert.equal(entry.ruleId, "r1");
  assert.equal(entry.hostId, "h1");
  assert.equal(entry.agentId, "a1");
  assert.equal(entry.agentTitle, "Agent a1");
  assert.equal(entry.tool, "Read");
  assert.equal(entry.summary, "/tmp/a");
  assert.ok(!Number.isNaN(Date.parse(entry.at)));
});

test("the approval log keeps only the newest 200 entries", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [{ id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "" }]);
  const h = harness(storage);
  h.agents.push(agent("a1", Array.from({ length: 205 }, (_, i) => request(`p${i}`))));
  await h.app.start();
  await flush();
  assert.equal(h.approved.length, 205);
  const log = h.app.list().log;
  assert.equal(log.length, 200, "capped at 200");
  assert.equal(log[0].summary, "/tmp/a");
  const stored = await storage.get<unknown[]>("autoApproveLog");
  assert.equal(stored?.length, 200);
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
