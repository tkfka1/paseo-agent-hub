import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoApprover, type AutoRule } from "../server/autoapprove.ts";
import type { AgentView } from "../server/views.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";
import { faultyStorage } from "./faultStorage.ts";

const rule: AutoRule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "" };
const request = { id: "p1", kind: "tool", name: "Read", input: { file_path: "/tmp/a" } };
const agent = {
  id: "a1",
  hostId: "h1",
  title: "Agent",
  status: "idle",
  pendingPermissions: [request],
  archivedAt: null,
} as unknown as AgentView;

function harness(storage: Storage, respond: (attempt: number) => Promise<void>) {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  let attempts = 0;
  const agents: AgentView[] = [];
  const manager = {
    on: (event: string, fn: (payload: any) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    agents: () => agents,
    api: () => ({
      agents: {
        ref: () => ({
          respondToPermission: async () => {
            attempts += 1;
            await respond(attempts);
          },
        }),
      },
    }),
  };
  const boards = { get: () => ({ groups: [], assign: {} }) };
  const warnings: Array<{ msg: string; extra?: object }> = [];
  const app = new AutoApprover(storage, manager as any, boards as any, (msg, extra) => warnings.push({ msg, extra }));
  return {
    app,
    agents,
    warnings,
    attempts: () => attempts,
    emitAgent: (value: AgentView = agent) => (listeners.get("agent") ?? []).forEach((fn) => fn(value)),
  };
}

const flush = () => new Promise((r) => setImmediate(r));

test("a failed auto-approve log save does not approve the same request again", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const storage = faultyStorage(inner, { set: (key) => key === "autoApproveLog" });
  const h = harness(storage, async () => {});
  h.agents.push(agent);
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1, "approved once");
  assert.match(h.warnings[0]?.msg ?? "", /log could not be saved/);

  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 1, "handled mark kept after a successful approval");
  assert.equal(h.app.list().log.length, 1, "the in-memory log still records it");
});

test("a failed permission response is retried on the next agent update", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(inner, async (attempt) => {
    if (attempt === 1) throw new Error("daemon offline");
  });
  h.agents.push(agent);
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1);
  assert.match(h.warnings[0]?.msg ?? "", /auto-approve failed/);
  assert.equal(h.app.list().log.length, 0);

  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 2, "retried because the permission is still pending");
  assert.equal(h.app.list().log.length, 1);
});
