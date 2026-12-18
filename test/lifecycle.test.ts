import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MAX_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createShutdown,
  createShutdownSignalHandler,
  parseShutdownTimeoutMs,
} from "../server/lifecycle.ts";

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

test("empty steps complete successfully and clear the watchdog timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const exits: number[] = [];
  const shutdown = createShutdown({ steps: [], exit: (code) => exits.push(code) });
  try {
    await shutdown("SIGTERM");
    assert.deepEqual(exits, [0]);
    t.mock.timers.tick(MAX_SHUTDOWN_TIMEOUT_MS);
    assert.deepEqual(exits, [0], "no late watchdog exit after completion");
  } finally {
    t.mock.timers.reset();
  }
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
  try {
    const pending = shutdown("SIGTERM");
    t.mock.timers.tick(1000);
    assert.deepEqual(exits, [1]);
    assert.match(logs[0], /timed out/);
    release();
    await pending;
    assert.deepEqual(exits, [1], "exit is called only once");
    assert.deepEqual(ran, [], "no further steps after a watchdog timeout");
  } finally {
    t.mock.timers.reset();
  }
});

test("watchdog timer stays referenced so a handle-less hanging step cannot exit 0", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const moduleUrl = new URL("../server/lifecycle.ts", import.meta.url).href;
  const script = `
    import { createShutdown } from ${JSON.stringify(moduleUrl)};
    const shutdown = createShutdown({
      steps: [{ name: "hang", run: () => new Promise(() => {}) }],
      timeoutMs: 100,
      exit: (code) => process.exit(code),
    });
    void shutdown("SIGTERM");
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 1, `hanging shutdown should be killed by the referenced watchdog: ${result.stderr}`);
});

test("timeout validation rejects invalid numbers and env strings", () => {
  assert.equal(parseShutdownTimeoutMs(undefined), DEFAULT_SHUTDOWN_TIMEOUT_MS);
  assert.equal(parseShutdownTimeoutMs("1"), 1);
  assert.equal(parseShutdownTimeoutMs(" 5000 "), 5000);
  assert.equal(parseShutdownTimeoutMs(String(MAX_SHUTDOWN_TIMEOUT_MS)), MAX_SHUTDOWN_TIMEOUT_MS);
  for (const raw of ["", " ", "abc", "NaN", "Infinity", "-Infinity", "-1", "0", "1.5", "1e3", String(MAX_SHUTDOWN_TIMEOUT_MS + 1)]) {
    assert.throws(
      () => parseShutdownTimeoutMs(raw),
      (error: unknown) => error instanceof RangeError && /HUB_SHUTDOWN_TIMEOUT_MS/.test(error.message),
      JSON.stringify(raw),
    );
  }
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, MAX_SHUTDOWN_TIMEOUT_MS + 1, "1000", null]) {
    assert.throws(
      () => createShutdown({ steps: [], timeoutMs: invalid as number, exit: () => {} }),
      (error: unknown) => error instanceof RangeError && /timeoutMs/.test(error.message),
      String(invalid),
    );
  }
});

test("throwing log and exit callbacks never reject shutdown or skip remaining steps", async () => {
  const ran: string[] = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps: [
      { name: "bad", run: () => { throw new Error("step failed"); } },
      { name: "good", run: () => ran.push("good") },
    ],
    exit: (code) => {
      exits.push(code);
      throw new Error("exit failed");
    },
    log: () => {
      throw new Error("log failed");
    },
  });
  await assert.doesNotReject(() => shutdown("SIGTERM"));
  assert.deepEqual(ran, ["good"]);
  assert.deepEqual(exits, [1]);
});

test("throwing log and exit callbacks during watchdog timeout still settle once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps: [{ name: "hang", run: () => new Promise(() => {}) }],
    timeoutMs: 100,
    exit: (code) => {
      exits.push(code);
      throw new Error("exit failed");
    },
    log: () => {
      throw new Error("log failed");
    },
  });
  try {
    const pending = shutdown("SIGTERM");
    t.mock.timers.tick(100);
    await assert.doesNotReject(() => pending);
    assert.deepEqual(exits, [1]);
    t.mock.timers.tick(1000);
    assert.deepEqual(exits, [1], "watchdog exits once even when exit throws");
  } finally {
    t.mock.timers.reset();
  }
});

test("a synchronous re-entrant shutdown call shares the same sequence", async () => {
  let reentrant: Promise<void> | null = null;
  const steps: string[] = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps: [
      {
        name: "first",
        run: () => {
          steps.push("first");
          reentrant = shutdown("SIGINT", 0);
        },
      },
      { name: "second", run: () => steps.push("second") },
    ],
    exit: (code) => exits.push(code),
  });
  const outer = shutdown("SIGTERM", 0);
  await outer;
  assert.equal(reentrant, outer, "re-entrant call receives the in-flight promise");
  assert.deepEqual(steps, ["first", "second"]);
  assert.deepEqual(exits, [0]);
});

test("exit severity escalates from 0 to 1 during shutdown and never downgrades", async () => {
  const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const exits: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const shutdown = createShutdown({
    steps: [{ name: "wait", run: () => gate }],
    exit: (code) => exits.push(code),
    log: (message, extra) => logs.push({ message, extra }),
  });
  const first = shutdown("SIGTERM", 0);
  await Promise.resolve();
  const escalated = shutdown("uncaughtException", 1);
  assert.equal(escalated, first);
  release();
  await first;
  assert.deepEqual(exits, [1], "higher severity wins");
  const entry = logs.find((item) => item.message === "shutdown exit code escalated");
  assert.equal(entry?.extra?.reason, "uncaughtException");
  assert.equal(entry?.extra?.from, 0);
  assert.equal(entry?.extra?.to, 1);

  const exits2: number[] = [];
  let release2!: () => void;
  const gate2 = new Promise<void>((resolve) => (release2 = resolve));
  const shutdown2 = createShutdown({
    steps: [{ name: "wait", run: () => gate2 }],
    exit: (code) => exits2.push(code),
  });
  const fatal = shutdown2("uncaughtException", 1);
  await Promise.resolve();
  shutdown2("SIGTERM", 0);
  release2();
  await fatal;
  assert.deepEqual(exits2, [1], "a later normal signal cannot downgrade a fatal exit");
});

test("after a non-terminating exit, a later fatal request escalates exit to 1", async () => {
  const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const exits: number[] = [];
  const shutdown = createShutdown({
    steps: [{ name: "ok", run: () => {} }],
    exit: (code) => exits.push(code),
    log: (message, extra) => logs.push({ message, extra }),
  });
  await shutdown("SIGTERM", 0);
  assert.deepEqual(exits, [0]);
  await shutdown("uncaughtException", 1);
  assert.deepEqual(exits, [0, 1], "fatal severity is honored even if the first exit returned");
  assert.equal(logs.at(-1)?.message, "shutdown exit code escalated");
  await shutdown("SIGTERM", 0);
  assert.deepEqual(exits, [0, 1], "same/lower severity after escalation does not call exit again");
});

test("signal handler ignores and logs repeated signals without throwing", () => {
  const calls: Array<[string, number | undefined]> = [];
  const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const handler = createShutdownSignalHandler((reason, code) => {
    calls.push([reason, code]);
    return Promise.resolve();
  }, {
    timeoutMs: 5000,
    log: (message, extra) => {
      logs.push({ message, extra });
      throw new Error("log failed");
    },
  });
  handler("SIGTERM");
  handler("SIGINT");
  handler("SIGTERM");
  assert.deepEqual(calls, [["SIGTERM", 0]]);
  assert.equal(logs.length, 2);
  assert.match(logs[0].message, /repeated shutdown signal ignored/);
  assert.equal(logs[0].extra?.signal, "SIGINT");
  assert.equal(logs[0].extra?.timeoutMs, 5000);
});
