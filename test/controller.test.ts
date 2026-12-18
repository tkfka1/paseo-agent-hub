import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOps } from "../server/controller.ts";

test("hub blocks: one JSON op per line, arrays too, bad lines reported", () => {
  const reply = [
    "확인해 볼게요.",
    "```hub",
    '{"op":"status"}',
    '{"op":"send","agent":2,"text":"테스트 돌려줘","mode":"queue"}',
    "not json",
    "```",
    "```hub",
    '[{"op":"read","agent":"#1","limit":5},{"op":"nope"}]',
    "```",
  ].join("\n");
  const { ops, errors } = parseOps(reply);
  assert.deepEqual(ops.map((o) => o.op), ["status", "send", "read"]);
  assert.equal(errors.length, 2);
  assert.deepEqual(parseOps("hub 블록 없음 ```js\nx\n```"), { ops: [], errors: [] });
});

test("auto-allow rules match by op, agent and controller", async () => {
  const { ruleAllows } = await import("../server/controller.ts");
  const rules = [
    { id: "1", op: "send" as const, agent: "h:a", from: "*" },
    { id: "2", op: "*" as const, agent: "*", from: "h:c2" },
  ];
  assert.equal(ruleAllows(rules, "send", "h:a", "h:c1")?.id, "1");
  assert.equal(ruleAllows(rules, "stop", "h:a", "h:c1"), undefined);
  assert.equal(ruleAllows(rules, "permission", "h:b", "h:c2")?.id, "2");
  assert.equal(ruleAllows([], "send", "h:a", "h:c1"), undefined);
});

test("controller requests, log and settings survive a restart", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage = { kind: "memory", get: async (k: string) => mem.get(k) as any, set: async (k: string, v: unknown) => void mem.set(k, v), close: async () => {} };
  const manager = { on() {}, agents: () => [], hosts: () => [] } as any;
  const boards = new BoardStore(storage as any);
  await boards.load();
  const c = new FavoritesController(manager, boards, () => {}, storage as any);
  await c.load();
  assert.equal(c.getConfig().notify, true);
  await c.setConfig({ notify: false, rules: [{ id: "r", op: "send", agent: "*", from: "*" }] });
  mem.set("controllerState", { pending: [{ id: "p1", op: { op: "stop", agent: 1 }, summary: "멈추기", at: new Date().toISOString(), from: "h:c" }], log: [] });
  const again = new FavoritesController(manager, boards, () => {}, storage as any);
  await again.load();
  assert.equal(again.state().pending[0].id, "p1");
  assert.equal(again.getConfig().notify, false);
  assert.equal(again.getConfig().rules.length, 1);
  // 취소 is logged and saved.
  await again.decide("p1", false);
  assert.equal((mem.get("controllerState") as any).log[0].result, "사용자가 취소함");
  assert.equal((mem.get("controllerState") as any).pending.length, 0);
});

test("an old controller process finishing after reload does not clear the new call's busy mark", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const storage: any = { kind: "memory", get: async () => undefined, set: async () => {}, delete: async () => {}, close: async () => {} };
  const boards = new BoardStore(storage);
  await boards.load();
  const pendingRefetches: Array<() => void> = [];
  const manager: any = {
    on() {},
    agents: () => [],
    hosts: () => [],
    connection: () => ({
      send: async () => {},
      api: {
        agents: {
          ref: () => ({
            timeline: {
              refetch: () =>
                new Promise((resolve) => {
                  pendingRefetches.push(() => resolve({ entries: [] }));
                }),
            },
          }),
        },
      },
    }),
  };
  const c = new FavoritesController(manager, boards, () => {}, storage);
  await c.load();

  const first = c.process("h:ctrl");
  assert.equal(pendingRefetches.length, 1);
  await c.reload();
  const second = c.process("h:ctrl");
  assert.equal(pendingRefetches.length, 2);

  // The pre-reload call settles first; it must not delete the busy entry owned by the new call.
  pendingRefetches[0]!();
  await first;
  const third = c.process("h:ctrl");
  assert.equal(pendingRefetches.length, 2, "a second process for the same controller is still blocked while the new call is busy");
  await third;

  pendingRefetches[1]!();
  await second;
  const fourth = c.process("h:ctrl");
  assert.equal(pendingRefetches.length, 3, "busy is released once the current call finishes");
  pendingRefetches[2]!();
  await fourth;
});

test("alerts: the master switch turns every route off", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  let onAgent: (v: any) => void = () => {};
  const sent: string[] = [];
  const view = (patch: any) => ({ hostId: "h", id: "w", title: "일꾼", status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null, lastError: null, preview: null, quota: null, archivedAt: null, ...patch });
  const manager: any = { on: (ev: string, fn: any) => ev === "agent" && (onAgent = fn), agents: () => [view({})], hosts: () => [], connection: () => ({ send: async (_id: string, text: string) => void sent.push(text) }) };
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setFavorite("h", "w", true);
  const c = new FavoritesController(manager, boards, () => {}, storage);
  await c.load();
  c.start();
  await c.setConfig({ routes: [{ from: "h:w", to: "h:r", kinds: { finished: false, error: true, permission: true } }] });
  const run = async (patch: any) => {
    onAgent(view({ status: "running" }));
    onAgent(view(patch));
    await new Promise((r) => setTimeout(r, 5300));
  };
  await run({});
  assert.equal(sent.length, 0, "작업 끝남 not routed");
  await run({ status: "error", lastError: "boom" });
  assert.match(sent.at(-1) ?? "", /#1 일꾼 오류로 멈춤: boom/);
  await c.setConfig({ notify: false });
  await run({ status: "error", lastError: "again" });
  assert.equal(sent.length, 1, "master switch off");
});

test("alert flush timer drops alerts for a removed host without an unhandled rejection", async (t) => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  let onAgent: (v: any) => void = () => {};
  const view = (patch: any) => ({
    hostId: "h",
    id: "w",
    title: "일꾼",
    status: "idle",
    pendingPermissions: [],
    requiresAttention: false,
    attentionReason: null,
    lastError: null,
    preview: null,
    quota: null,
    archivedAt: null,
    ...patch,
  });
  const manager: any = {
    on: (ev: string, fn: any) => ev === "agent" && (onAgent = fn),
    agents: () => [view({})],
    hosts: () => [],
    connection: () => {
      throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    },
  };
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setFavorite("h", "w", true);
  const controller = new FavoritesController(manager, boards, () => {}, storage);
  const warnings: string[] = [];
  (controller as any).warn = (msg: string) => void warnings.push(msg);
  await controller.load();
  controller.start();
  await controller.setConfig({ routes: [{ from: "h:w", to: "h:r", kinds: { finished: false, error: true, permission: true } }] });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    onAgent(view({ status: "running" }));
    onAgent(view({ status: "error", lastError: "boom" }));
    t.mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.ok(warnings.some((warning) => /controller alert failed/.test(warning)));
});

test("routes: each favorite's finished / error / permission go to the agent chosen for it", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  let onAgent: (v: any) => void = () => {};
  const sent: Array<[string, string]> = [];
  const view = (id: string, patch: any = {}) => ({ hostId: "h", id, title: id, status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null, lastError: null, preview: null, quota: null, archivedAt: null, ...patch });
  const manager: any = {
    on: (ev: string, fn: any) => ev === "agent" && (onAgent = fn),
    agents: () => ["a", "b", "c"].map((id) => view(id)),
    hosts: () => [],
    connection: () => ({ send: async (id: string, text: string) => void sent.push([id, text]), api: { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "완료" } }] }) } }) } } }),
  };
  const boards = new BoardStore(storage);
  await boards.load();
  for (const id of ["a", "b", "c"]) await boards.setFavorite("h", id, true);
  const c = new FavoritesController(manager, boards, () => {}, storage);
  await c.load();
  c.start();
  await c.setConfig({ routes: [{ from: "h:a", to: "h:b", kinds: { finished: true, error: false, permission: false } }, { from: "h:c", to: "h:b", kinds: { finished: false, error: true, permission: false } }] });
  const turn = async (id: string, patch: any = {}) => {
    onAgent(view(id, { status: "running" }));
    onAgent(view(id, patch));
  };
  await turn("a");
  await turn("c");
  await turn("c", { status: "error", lastError: "boom" });
  await new Promise((r) => setTimeout(r, 5300));
  assert.equal(sent.length, 1, "one batched alert to b");
  assert.equal(sent[0][0], "b");
  assert.match(sent[0][1], /#1 a 작업 끝남/);
  assert.match(sent[0][1], /#3 c 오류로 멈춤: boom/);
  assert.doesNotMatch(sent[0][1], /c 작업 끝남/, "c's finished is not routed");
  assert.match(sent[0][1], /```hub/, "the receiver is told how to act");
});

test("controller stop drains an in-flight process and then performs no ops, report or state save", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const writes: string[] = [];
  const storage: any = {
    kind: "memory",
    get: async (k: string) => mem.get(k),
    set: async (k: string, v: unknown) => {
      writes.push(k);
      mem.set(k, v);
    },
    delete: async (k: string) => void mem.delete(k),
    close: async () => {},
  };
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setFavorite("h", "w", true);
  const worker = { hostId: "h", id: "w", title: "Worker", status: "idle", pendingPermissions: [], requiresAttention: false, archivedAt: null };
  const sent: Array<{ id: string; text: string }> = [];
  let releaseTail!: (value: unknown) => void;
  let tailStarted!: () => void;
  const tailStartedPromise = new Promise<void>((resolve) => (tailStarted = resolve));
  const tail = new Promise((resolve) => (releaseTail = resolve));
  const manager: any = {
    on() {},
    off() {},
    agents: () => [worker],
    hosts: () => [],
    connection: () => ({
      send: async (id: string, text: string) => void sent.push({ id, text }),
      api: {
        agents: {
          ref: () => ({
            timeline: {
              refetch: () => {
                tailStarted();
                return tail;
              },
            },
          }),
        },
      },
    }),
  };
  let changes = 0;
  const c = new FavoritesController(manager, boards, () => changes++, storage);
  await c.load();
  await c.setConfig({ rules: [{ id: "r", op: "send", agent: "h:w", from: "h:c" }] });
  const running = c.process("h:c");
  await tailStartedPromise;
  writes.length = 0;
  changes = 0;
  let stopped = false;
  const stopping = c.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, "stop waits for the in-flight process");
  releaseTail({
    entries: [
      { timestamp: "1", item: { type: "user_message", text: "go" } },
      { timestamp: "2", item: { type: "assistant_message", text: '```hub\n{"op":"send","agent":"w","text":"hello","mode":"queue"}\n```' } },
    ],
  });
  await Promise.all([running, stopping]);
  assert.equal(stopped, true);
  assert.deepEqual(sent, [], "no op or report runs after stop");
  assert.deepEqual(writes, [], "no controller state is saved after stop");
  assert.equal(changes, 0);
});

test("controller stop drains in-flight decide and skips post-stop log, save and report", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const writes: string[] = [];
  const storage: any = {
    kind: "memory",
    get: async (k: string) => mem.get(k),
    set: async (k: string, v: unknown) => {
      writes.push(k);
      mem.set(k, v);
    },
    delete: async (k: string) => void mem.delete(k),
    close: async () => {},
  };
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setFavorite("h", "w", true);
  mem.set("controllerState", {
    pending: [{ id: "p1", op: { op: "send", agent: 1, text: "hello" }, summary: "send", at: new Date().toISOString(), from: "h:c" }],
    log: [],
  });
  const worker = { hostId: "h", id: "w", title: "Worker", status: "idle", pendingPermissions: [], requiresAttention: false, archivedAt: null };
  const reports: string[] = [];
  let releaseSend!: () => void;
  let sendStarted!: () => void;
  const sendStartedPromise = new Promise<void>((resolve) => (sendStarted = resolve));
  const sendGate = new Promise<void>((resolve) => (releaseSend = resolve));
  const manager: any = {
    on() {},
    off() {},
    agents: () => [worker],
    hosts: () => [],
    connection: () => ({
      send: async (id: string, text: string) => {
        if (id === "w") {
          sendStarted();
          await sendGate;
        } else {
          reports.push(text);
        }
      },
      api: { agents: { ref: () => ({ respondToPermission: async () => {} }) } },
    }),
  };
  let changes = 0;
  const c = new FavoritesController(manager, boards, () => changes++, storage);
  await c.load();
  const deciding = c.decide("p1", true, { actor: "token" });
  await sendStartedPromise;
  writes.length = 0;
  changes = 0;
  let stopped = false;
  const stopping = c.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, "stop waits for the in-flight decide");
  releaseSend();
  const [result] = await Promise.all([deciding, stopping]);
  assert.equal(result, "보냄");
  assert.deepEqual(writes, [], "no decision log/state is saved after stop");
  assert.deepEqual(reports, [], "no report is sent after stop");
  assert.equal(changes, 0);
});
