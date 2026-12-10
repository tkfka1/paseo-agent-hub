import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HostConnection } from "../server/hosts.ts";
import { HeldStore, TurnStore } from "../server/stores.ts";
import type { SavedHost } from "../server/store.ts";

type Status = { status: string; reason?: string };

/** A daemon client that the test drives: connect results, then connection status changes. */
function fakeDaemon() {
  const d = {
    connects: [] as Array<"ok" | Error>,
    made: 0,
    closed: 0,
    listeners: new Set<(s: Status) => void>(),
    push(s: Status) {
      for (const l of [...d.listeners]) l(s);
    },
    client() {
      d.made += 1;
      return {
        connect: async () => {
          const next = d.connects.shift() ?? "ok";
          if (next !== "ok") throw next;
        },
        close: async () => void (d.closed += 1),
        getLastServerInfoMessage: () => ({ serverId: "srv1", hostname: "box", version: "0.20.2" }),
        subscribeConnectionStatus: (cb: (s: Status) => void) => {
          d.listeners.add(cb);
          return () => d.listeners.delete(cb);
        },
      } as never;
    },
    api() {
      const list = async () => ({ entries: [], subscription: { subscribe: () => {}, release: () => {} } });
      return { agents: { list }, workspaces: { list } } as never;
    },
  };
  return d;
}

function connection(d: ReturnType<typeof fakeDaemon>) {
  const saved: SavedHost = { id: "h1", label: "집", enabled: true, connection: "127.0.0.1:6767", createdAt: "2026-12-09T00:00:00Z" };
  const events: string[] = [];
  const c = new HostConnection(saved, (e) => events.push(e), new HeldStore(() => {}), new TurnStore(() => {}), { client: () => d.client(), api: () => d.api() });
  return { c, events };
}
const settle = async (t: TestContext) => {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
  }
  void t;
};

test("a failed connect is retried with growing delays, then goes online", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.connects = [new Error("connect ECONNREFUSED"), new Error("connect ECONNREFUSED"), "ok"];
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "offline");
  assert.match(c.error ?? "", /연결이 거부/);
  assert.equal(d.made, 1);
  t.mock.timers.tick(999);
  await settle(t);
  assert.equal(d.made, 1, "first retry waits 1s");
  t.mock.timers.tick(1);
  await settle(t);
  assert.equal(d.made, 2);
  assert.equal(c.status, "offline");
  t.mock.timers.tick(1999);
  await settle(t);
  assert.equal(d.made, 2, "second retry waits 2s");
  t.mock.timers.tick(1);
  await settle(t);
  assert.equal(d.made, 3);
  assert.equal(c.status, "online");
  assert.equal(c.version, "0.20.2");
  assert.equal(c.hostname, "box");
  assert.ok(c.health.onlineSince);
  assert.equal(c.health.drops, 0, "failing to connect is not a drop");
  await c.stop();
});

test("the retry delay stops growing at 30 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.connects = Array.from({ length: 12 }, () => new Error("connect ECONNREFUSED"));
  const { c } = connection(d);
  c.start();
  await settle(t);
  const delays: number[] = [];
  for (let i = 0; i < 8; i++) {
    const before = d.made;
    let waited = 0;
    while (d.made === before && waited < 40_000) {
      t.mock.timers.tick(500);
      waited += 500;
      await settle(t);
    }
    delays.push(waited);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  await c.stop();
});

test("a wrong password stops retrying and says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.connects = [Object.assign(new Error("rejected"), { reason: "incorrect_password" })];
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "error");
  assert.equal(c.authFailure, "incorrect_password");
  assert.equal(c.error, "비밀번호가 틀립니다.");
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1, "no retry");
  await c.stop();
});

test("a link that drops and comes back is counted, and the reason is kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "online");
  const since = c.health.onlineSince;
  assert.ok(since);

  d.push({ status: "disconnected", reason: "Transport closed" });
  assert.equal(c.status, "offline");
  assert.equal(c.health.onlineSince, null);
  assert.equal(c.health.drops, 1);
  assert.match(c.health.lastDropReason ?? "", /연결이 끊겼습니다/);
  assert.ok(c.health.lastDropAt);

  d.push({ status: "connecting" });
  assert.equal(c.status, "connecting");
  assert.equal(c.health.drops, 1, "reconnecting is not another drop");

  d.push({ status: "connected" });
  assert.equal(c.status, "online");
  assert.ok(c.health.onlineSince);
  assert.equal(c.authFailure, null);

  d.push({ status: "disconnected", reason: "Transport closed" });
  assert.equal(c.health.drops, 2);
  assert.equal(d.made, 1, "the SDK reconnects by itself, the hub does not open a second client");
  await c.stop();
});

test("a password that changes while connected asks for the new one and closes the client", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  const { c } = connection(d);
  c.start();
  await settle(t);
  d.push({ status: "disconnected", reason: "Incorrect password" });
  await settle(t);
  assert.equal(c.status, "error");
  assert.equal(c.authFailure, "incorrect_password");
  assert.equal(d.closed, 1);
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1);
  await c.stop();
});

test("after stop(), no retry is scheduled", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.connects = [new Error("connect ECONNREFUSED")];
  const { c } = connection(d);
  c.start();
  await settle(t);
  await c.stop();
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1);
});

test("a disabled host never connects", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  const saved: SavedHost = { id: "h2", label: "꺼짐", enabled: false, connection: "127.0.0.1:6767", createdAt: "2026-12-09T00:00:00Z" };
  const c = new HostConnection(saved, () => {}, new HeldStore(() => {}), new TurnStore(() => {}), { client: () => d.client(), api: () => d.api() });
  c.start();
  await settle(t);
  assert.equal(c.status, "disabled");
  assert.equal(d.made, 0);
  await c.stop();
});

test("providers that can steer: built-in ones and configured ones that extend them", async () => {
  const { steerProvidersOf } = await import("../server/hosts.ts");
  const configured = { kiro: { extends: "acp" }, "qwen-code": { extends: "acp" }, mcodex: { extends: "codex" }, deep: { extends: "mcodex" }, opencode: {}, grok: { extends: "acp" } };
  const list = steerProvidersOf(configured, ["antigravity", "claude"]);
  for (const p of ["claude", "codex", "mcodex", "deep", "opencode"]) assert.ok(list.includes(p), p);
  for (const p of ["kiro", "qwen-code", "grok", "antigravity", "acp"]) assert.ok(!list.includes(p), p);
  assert.deepEqual(steerProvidersOf({ loop: { extends: "loop" } }, []).includes("loop"), false, "a loop does not hang");
});
