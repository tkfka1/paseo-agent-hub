import { test } from "node:test";
import assert from "node:assert/strict";
import { createShutdown } from "../server/lifecycle.ts";

test("graceful shutdown runs steps in order once and exits 0", async () => {
  const order: string[] = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps: [
      { name: "a", run: () => order.push("a") },
      { name: "b", run: async () => void (await Promise.resolve(), order.push("b")) },
      { name: "c", run: () => order.push("c") },
    ],
    exit: (code) => exits.push(code),
  });
  await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(exits, [0], "the second signal shares the first shutdown");
});

test("a failing step is logged and the rest still run; exit code is 1", async () => {
  const ran: string[] = [];
  const exits: number[] = [];
  const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const shutdown = createShutdown({
    steps: [
      { name: "bad", run: () => { throw new Error("close failed"); } },
      { name: "good", run: () => ran.push("good") },
    ],
    exit: (code) => exits.push(code),
    log: (message, extra) => logs.push({ message, extra }),
  });
  await shutdown("SIGTERM");
  assert.deepEqual(ran, ["good"]);
  assert.deepEqual(exits, [1]);
  assert.equal(logs[0].message, "shutdown step failed");
  assert.equal(logs[0].extra?.step, "bad");
  assert.equal(logs[0].extra?.error, "close failed");
});

test("a non-zero exit code from an error path is preserved even when steps succeed", async () => {
  const exits: number[] = [];
  const shutdown = createShutdown({ steps: [{ name: "a", run: () => {} }], exit: (code) => exits.push(code) });
  await shutdown("uncaughtException", 1);
  assert.deepEqual(exits, [1]);
});

test("the watchdog exits once with 1 when a step hangs, and later completion does not exit again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs: string[] = [];
  const exits: number[] = [];
  let release!: () => void;
  const hanging = new Promise<void>((resolve) => (release = resolve));
  const ran: string[] = [];
  const shutdown = createShutdown({
    steps: [
      { name: "hang", run: () => hanging },
      { name: "after", run: () => ran.push("after") },
    ],
    timeoutMs: 1000,
    exit: (code) => exits.push(code),
    log: (message) => logs.push(message),
  });
  const pending = shutdown("SIGTERM");
  t.mock.timers.tick(1000);
  assert.deepEqual(exits, [1]);
  assert.match(logs[0], /timed out/);
  release();
  await pending;
  assert.deepEqual(exits, [1], "exit is called only once");
  assert.deepEqual(ran, [], "no further steps after a watchdog timeout");
  t.mock.timers.reset();
});
