import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoApprover, type AutoApproverOptions, type AutoRule } from "../server/autoapprove.ts";
import type { AgentView } from "../server/views.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";
import { faultyStorage } from "./faultStorage.ts";

const rule: AutoRule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-17T00:00:00.000Z" };
const request = (id: string, path = `/tmp/${id}`) => ({ id, kind: "tool", name: "Read", input: { file_path: path } });
const agent = (permissions: unknown[], extra: Partial<AgentView> = {}) =>
  ({
    id: "a1",
    hostId: "h1",
    title: "Agent",
    status: "idle",
    pendingPermissions: permissions,
    archivedAt: null,
    ...extra,
  }) as unknown as AgentView;

function harness(
  storage: Storage,
  respond: (requestId: string, attempt: number) => Promise<void>,
  options: AutoApproverOptions = {},
  extra: { apiError?: () => unknown; warnHandler?: (msg: string, extra?: object) => void } = {},
) {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  let attempts = 0;
  const byRequest: Record<string, number> = {};
  const agents: AgentView[] = [];
  const manager = {
    on: (event: string, fn: (payload: any) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    agents: () => agents,
    api: () => {
      if (extra.apiError) {
        const error = extra.apiError();
        if (error !== undefined) throw error;
      }
      return {
        agents: {
          ref: () => ({
            respondToPermission: (body: { requestId: string }) => {
              attempts += 1;
              byRequest[body.requestId] = (byRequest[body.requestId] ?? 0) + 1;
              return respond(body.requestId, attempts);
            },
          }),
        },
      };
    },
  };
  const boards = { get: () => ({ groups: [], assign: {} }) };
  const warnings: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  const app = new AutoApprover(
    storage,
    manager as any,
    boards as any,
    (msg, detail) => {
      warnings.push({ msg, extra: detail as Record<string, unknown> | undefined });
      extra.warnHandler?.(msg, detail);
    },
    options,
  );
  return {
    app,
    agents,
    warnings,
    attempts: () => attempts,
    byRequest: () => byRequest,
    emitAgent: (value: AgentView = agent([request("p1")])) => (listeners.get("agent") ?? []).forEach((fn) => fn(value)),
  };
}

const flush = () => new Promise((r) => setImmediate(r));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timersOf = (app: AutoApprover) => (app as unknown as { retryTimers: Map<string, unknown> }).retryTimers;
const handledOf = (app: AutoApprover) => (app as unknown as { handled: Map<string, unknown> }).handled;

test("a failed auto-approve log save does not approve the same request again", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const storage = faultyStorage(inner, { set: (key) => key === "autoApproveLog" });
  const h = harness(storage, async () => {});
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1, "approved once");
  assert.match(h.warnings[0]?.msg ?? "", /log could not be saved/);
  assert.equal(h.warnings[0]?.extra?.requestId, "p1");

  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 1, "handled mark kept after a successful approval");
  assert.equal(h.app.list().log.length, 1, "the in-memory log still records it");
});

test("a failed permission response is retried with exponential backoff, context and an attempt cap", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  let now = 1000;
  const h = harness(inner, async () => {
    throw new Error("daemon offline");
  }, { maxAttempts: 3, retryBaseMs: 100, retryMaxMs: 150, now: () => now });
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1);
  assert.equal(h.warnings[0]?.msg, "auto-approve failed");
  assert.deepEqual(h.warnings[0]?.extra, {
    hostId: "h1",
    agentId: "a1",
    agentTitle: "Agent",
    requestId: "p1",
    ruleId: "r1",
    tool: "Read",
    attempt: 1,
    maxAttempts: 3,
    permanent: false,
    error: "daemon offline",
    retryInMs: 100,
  });

  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 1, "not retried before the backoff expires");
  now += 99;
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 1);
  now += 1;
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 2, "retried after 100ms");
  assert.equal(h.warnings[1]?.extra?.attempt, 2);
  assert.equal(h.warnings[1]?.extra?.retryInMs, 150, "delay is capped by retryMaxMs");

  now += 149;
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 2);
  now += 1;
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 3);
  assert.equal(h.warnings[2]?.extra?.attempt, 3);
  assert.equal(h.warnings[2]?.extra?.retryInMs, undefined, "no retry is scheduled after the cap");

  now += 60_000;
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 3, "gives up after maxAttempts");
  assert.equal(h.app.list().log.length, 0);
});

test("a transient failure retries automatically after backoff without another manager event", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(
    inner,
    async (_, attempt) => {
      if (attempt === 1) throw new Error("daemon offline");
    },
    { retryBaseMs: 15, maxAttempts: 2 },
  );
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1);
  assert.match(h.warnings[0]?.msg ?? "", /auto-approve failed/);
  assert.equal(h.app.list().log.length, 0);
  assert.equal(timersOf(h.app).size, 1, "one retry timer is scheduled");

  // Repeated manager events while the backoff is pending must not schedule duplicate timers.
  h.emitAgent();
  h.emitAgent();
  assert.equal(timersOf(h.app).size, 1);
  assert.equal(h.attempts(), 1);

  await wait(60);
  assert.equal(h.attempts(), 2, "retried automatically while the permission is still pending");
  assert.equal(h.app.list().log.length, 1);
  assert.equal(timersOf(h.app).size, 0, "timer is cleaned up after approval");
});

test("permanent failures stop retrying automatically and non-Error rejections are formatted safely", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(
    inner,
    async (_, attempt) => {
      if (attempt === 1) throw "offline";
      throw { status: 404, message: "request already resolved" };
    },
    { retryBaseMs: 10, maxAttempts: 5 },
  );
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 1);
  assert.equal(h.warnings[0]?.extra?.error, "offline");
  await wait(50);
  assert.equal(h.attempts(), 2);
  assert.equal(h.warnings[1]?.extra?.error, "request already resolved");
  assert.equal(h.warnings[1]?.extra?.permanent, true);
  assert.equal(timersOf(h.app).size, 0, "no retry timer after permanent failure");
  await wait(30);
  assert.equal(h.attempts(), 2, "permanent failure is not retried");
});

test("a throwing warning handler does not cause an unhandled rejection", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const h = harness(inner, async () => {
      throw new Error("daemon offline");
    }, { maxAttempts: 1 }, { warnHandler: () => {
      throw new Error("warning sink failed");
    } });
    h.agents.push(agent([request("p1")]));
    await h.app.start();
    await flush();
    assert.equal(h.attempts(), 1);
    assert.equal(h.warnings.length, 1);
    assert.ok(logged.some((line) => /warning handler failed: warning sink failed/.test(line)));
  } finally {
    console.error = original;
  }
});

test("synchronous manager.api failures are handled without unhandled rejections", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(inner, async () => {}, { maxAttempts: 1 }, { apiError: () => new Error("manager api unavailable") });
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(h.attempts(), 0);
  assert.equal(h.warnings[0]?.msg, "auto-approve failed");
  assert.equal(h.warnings[0]?.extra?.error, "manager api unavailable");
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 0);
});

test("a hanging permission RPC times out instead of leaving the request handled forever", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(inner, () => new Promise<void>(() => {}), { requestTimeoutMs: 25, maxAttempts: 1 });
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(h.attempts(), 1);
  assert.match(String(h.warnings[0]?.extra?.error ?? ""), /timed out after 25ms/);
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 1, "the timed-out attempt was finalized, not retried forever here");
  assert.equal(timersOf(h.app).size, 0);
});

test("a timed-out RPC outcome is treated as unknown and not retried to avoid duplicate approvals", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(inner, () => new Promise<void>(() => {}), { requestTimeoutMs: 20, retryBaseMs: 10, maxAttempts: 4 });
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await wait(80);
  assert.equal(h.attempts(), 1, "no automatic retry after an ambiguous timeout");
  assert.equal(h.warnings[0]?.extra?.permanent, true);
  assert.equal(h.warnings[0]?.extra?.outcomeUnknown, true);
  assert.equal(timersOf(h.app).size, 0);
});

test("retry timers are cleaned up when the request is pruned or its rule is removed", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(
    inner,
    async () => {
      throw new Error("daemon offline");
    },
    { retryBaseMs: 40, maxAttempts: 3 },
  );
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(timersOf(h.app).size, 1);
  h.emitAgent(agent([]));
  assert.equal(timersOf(h.app).size, 0, "pruning the pending request clears its timer");
  assert.equal(handledOf(h.app).size, 0);
  await wait(70);
  assert.equal(h.attempts(), 1);

  h.emitAgent(agent([request("p2")]));
  await flush();
  assert.equal(h.attempts(), 2);
  assert.equal(timersOf(h.app).size, 1);
  await h.app.remove(rule.id);
  assert.equal(timersOf(h.app).size, 0, "removing the rule clears retry timers");
  assert.equal(handledOf(h.app).size, 0);
  await wait(70);
  assert.equal(h.attempts(), 2, "no retry after the rule was removed");
});

test("retry timers are cleaned up on reload and after an agent disappears", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  let succeed = false;
  const h = harness(
    inner,
    async () => {
      if (!succeed) throw new Error("daemon offline");
    },
    { retryBaseMs: 20, maxAttempts: 3 },
  );
  h.agents.push(agent([request("p1")]));
  await h.app.start();
  await flush();
  assert.equal(timersOf(h.app).size, 1);
  await inner.set("autoApprove", []);
  await h.app.reload();
  assert.equal(timersOf(h.app).size, 0, "reload clears timers");
  assert.equal(handledOf(h.app).size, 0, "reload clears handled state");
  await wait(50);
  assert.equal(h.attempts(), 1, "the pre-reload retry did not run");

  await inner.set("autoApprove", [rule]);
  await h.app.reload();
  h.agents.push(agent([request("p1")]));
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 2);
  assert.equal(timersOf(h.app).size, 1);
  h.agents.length = 0;
  await wait(60);
  assert.equal(h.attempts(), 2, "missing agent is not retried");
  assert.equal(timersOf(h.app).size, 0, "timer is dropped when its agent is gone");
  assert.equal(handledOf(h.app).size, 0);

  succeed = true;
  h.agents.push(agent([request("p1")]));
  h.emitAgent();
  await flush();
  assert.equal(h.attempts(), 3, "the request can be approved once the agent returns");
});

test("concurrent approvals serialize log saves and never persist an older snapshot last", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  let logSets = 0;
  let active = 0;
  let maxActive = 0;
  let startedFirst!: () => void;
  const firstStarted = new Promise<void>((resolve) => (startedFirst = resolve));
  let releaseFirst!: () => void;
  const release = new Promise<void>((resolve) => (releaseFirst = resolve));
  let secondDone!: () => void;
  const secondSettled = new Promise<void>((resolve) => (secondDone = resolve));
  const storage: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    set: async (key, value) => {
      if (key === "autoApproveLog") {
        logSets += 1;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (logSets === 1) {
          startedFirst();
          await release;
        }
        try {
          await inner.set(key, value);
        } finally {
          active -= 1;
          if (logSets === 2) secondDone();
        }
      } else {
        await inner.set(key, value);
      }
    },
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = harness(storage, async () => {});
  h.agents.push(agent([request("p1", "/tmp/one"), request("p2", "/tmp/two")]));
  await h.app.start();
  await firstStarted;
  let settled = false;
  void secondSettled.then(() => (settled = true));
  releaseFirst();
  for (let i = 0; i < 50 && !settled; i++) await flush();
  assert.equal(logSets, 2);
  assert.equal(maxActive, 1, "log saves ran one at a time");
  const stored = await inner.get<Array<{ summary: string }>>("autoApproveLog");
  assert.deepEqual(stored?.map((entry) => entry.summary), ["/tmp/one", "/tmp/two"], "the last persisted snapshot contains both entries");
  assert.equal(h.app.list().log.length, 2);
});

test("handled tracking keeps in-flight entries, evicts only the oldest approved one at the cap, and prunes removed requests", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(
    inner,
    (requestId) => {
      if (requestId === "p1") return new Promise<void>(() => {});
      return Promise.resolve();
    },
    { handledLimit: 2, requestTimeoutMs: 60_000 },
  );
  const p1 = request("p1");
  const p2 = request("p2");
  const p3 = request("p3");
  h.agents.push(agent([p1, p2]));
  await h.app.start();
  await flush();
  assert.deepEqual(h.byRequest(), { p1: 1, p2: 1 });

  // Adding p3 exceeds the cap; p1 is in flight and must stay, so the oldest approved entry (p2) is evicted.
  h.emitAgent(agent([p1, p2, p3]));
  await flush();
  assert.deepEqual(h.byRequest(), { p1: 1, p2: 1, p3: 1 });

  // p3 leaves the snapshot and is pruned; p2 (evicted) is approved again because it is still pending.
  h.emitAgent(agent([p1, p2]));
  await flush();
  assert.deepEqual(h.byRequest(), { p1: 1, p2: 2, p3: 1 });

  // Once a finished request leaves the snapshot, its handled mark is pruned.
  h.emitAgent(agent([]));
  await flush();
  h.emitAgent(agent([p2]));
  await flush();
  assert.deepEqual(h.byRequest(), { p1: 1, p2: 3, p3: 1 });
});

test("handled cap preserves pending failed and retry entries instead of evicting them", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [rule]);
  const h = harness(
    inner,
    async (requestId) => {
      if (requestId === "p1") throw Object.assign(new Error("already resolved"), { status: 404 });
      if (requestId === "p2") throw new Error("daemon offline");
    },
    { handledLimit: 2, retryBaseMs: 10_000, maxAttempts: 3 },
  );
  const p1 = request("p1");
  const p2 = request("p2");
  const p3 = request("p3");
  h.agents.push(agent([p1, p2]));
  await h.app.start();
  await flush();
  assert.equal(h.byRequest().p1, 1);
  assert.equal(h.byRequest().p2, 1);

  // Both entries are pending (failed/retry) and cannot be evicted even though the cap is 2.
  h.emitAgent(agent([p1, p2, p3]));
  await flush();
  assert.equal(handledOf(h.app).size, 2, "only p3's completed approval was evicted at the cap");
  assert.equal(h.byRequest().p3, 1);
  assert.equal(timersOf(h.app).size, 1, "retry timer for p2 remains");

  h.emitAgent(agent([p1, p2]));
  await flush();
  assert.equal(h.byRequest().p1, 1, "pending permanent failure is not re-approved");
  assert.equal(h.byRequest().p2, 1, "pending transient retry waits for its backoff");
  h.emitAgent(agent([]));
  assert.equal(timersOf(h.app).size, 0);
  assert.equal(handledOf(h.app).size, 0);
});

test("malformed pendingPermissions entries do not throw during pruning", async () => {
  const inner = memoryStorage();
  const h = harness(inner, async () => {});
  h.agents.push(agent([null, undefined, 42, {}, { id: 7 }, request("p1")]));
  await assert.doesNotReject(async () => {
    await h.app.start();
    h.emitAgent(agent([null]));
  });
  assert.equal(h.attempts(), 0);
});
