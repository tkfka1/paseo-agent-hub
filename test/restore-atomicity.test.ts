import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { HostManager } from "../server/hostManager.ts";
import { HostStore, type SavedHost } from "../server/store.ts";
import { BoardStore } from "../server/boards.ts";
import { RecordStore } from "../server/records.ts";
import { ThumbStore } from "../server/thumbs.ts";
import { HubSettingsStore } from "../server/settings.ts";
import { Notifier } from "../server/notify.ts";
import { AutoApprover } from "../server/autoapprove.ts";
import { Automation } from "../server/automation.ts";
import { FavoritesController } from "../server/controller.ts";
import { RestoreGate } from "../server/restoreGate.ts";
import { bindHostStatePersistence, restoreBackup, type RestoreServices } from "../server/restore.ts";
import { hostsRoutes } from "../server/routes/hosts.ts";
import { boardsRoutes } from "../server/routes/boards.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const backupWith = (data: Record<string, unknown>) => ({
  format: "paseo-agent-hub-backup",
  version: 1,
  createdAt: "2026-12-18T00:00:00.000Z",
  data,
});
const host = (id: string, patch: Partial<SavedHost> = {}): SavedHost => ({
  id,
  label: id,
  connection: `tcp://${id}:1`,
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...patch,
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function createHarness(target: Storage) {
  const gate = new RestoreGate();
  const store = new HostStore(target, gate);
  const manager = new HostManager(store, gate);
  const spawned: string[] = [];
  const stopped: string[] = [];
  (manager as any).verify = async () => ({ hostname: "verified" });
  (manager as any).spawn = function (this: any, saved: SavedHost) {
    spawned.push(saved.id);
    const connection = {
      saved,
      agents: new Map(),
      workspaces: new Map(),
      view: () => ({ id: saved.id, label: saved.label, connection: saved.connection, status: "online" }),
      start() {},
      stop: async () => {
        stopped.push(saved.id);
      },
    };
    this.connections.set(saved.id, connection);
  };
  const boards = new BoardStore(target, gate);
  const records = new RecordStore(target, () => {}, gate);
  const thumbs = new ThumbStore(target, 300, gate);
  const notifier = new Notifier(target, (id) => id, () => {}, gate);
  const settings = new HubSettingsStore(target, (value) => notifier.setFilter((kind) => value.notify[kind]), gate);
  const autoApprover = new AutoApprover(target, manager as any, boards, () => {}, { gate });
  const automation = new Automation(target, manager as any, { usage: async () => [], push: async () => {}, onChange: () => {}, log: () => {} }, gate);
  const controller = new FavoritesController(manager as any, boards, () => {}, target, records, gate);
  const services: RestoreServices = {
    storage: target,
    manager,
    boards,
    records,
    thumbs,
    settings,
    notifier,
    autoApprover,
    automation,
    controller,
    publishBoards: () => {},
    gate,
  };
  const load = async () => {
    await boards.load();
    await records.load();
    await thumbs.load();
    manager.held.load(await target.get("held"));
    manager.turns.load(await target.get("turns"));
    await settings.load();
    await notifier.start(manager);
    await autoApprover.start();
    await automation.load();
    await controller.load();
    bindHostStatePersistence(manager, target, gate);
    await manager.start();
  };
  return { target, gate, store, manager, spawned, stopped, boards, records, thumbs, notifier, settings, autoApprover, automation, controller, services, load };
}

test("restore gate nests shared operations without deadlocking and still drains their writes", async () => {
  const gate = new RestoreGate();
  const started = deferred();
  const release = deferred();
  const events: string[] = [];
  const operation = gate.run(async () => {
    started.resolve();
    await release.promise;
    await gate.run(async () => {
      const write = gate.runIfOpen(async () => {
        events.push("write-start");
        await tick();
        events.push("write-done");
      });
      await write;
      events.push("nested-done");
    });
    events.push("operation-done");
  });
  await started.promise;
  let exclusiveDone = false;
  const exclusive = gate.exclusive(async () => {
    events.push("restore");
    exclusiveDone = true;
  });
  await tick();
  assert.equal(exclusiveDone, false, "restore waits for the whole active operation");
  release.resolve();
  await Promise.all([operation, exclusive]);
  assert.equal(exclusiveDone, true);
  assert.deepEqual(events, ["write-start", "write-done", "nested-done", "operation-done", "restore"]);
});

test("HostManager.add during restore does not leave a ghost connection for the overwritten host", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("hold")]);
  let delayHosts = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "hosts" && delayHosts) {
        delayHosts = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  delayHosts = true;
  const adding = h.manager.add({ label: "new", connection: "tcp://new:1" });
  await started.promise;
  let restored = false;
  const restoring = restoreBackup(h.services, backupWith({ hosts: [host("restored", { label: "restored" })] })).then(() => (restored = true));
  await tick();
  assert.equal(restored, false, "restore waits for the in-flight add before importing");
  release.resolve();
  await Promise.all([adding, restoring]);
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((x) => x.id), ["restored"]);
  assert.deepEqual(h.manager.hosts().map((x) => x.id), ["restored"]);
  assert.deepEqual([...(h.manager as any).connections.keys()], ["restored"]);
  assert.equal(h.manager.hosts()[0].label, "restored");
});

test("HostManager.update during restore keeps restored metadata and connection, never the stale patch", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("h1", { label: "old", connection: "tcp://old:1" })]);
  let delayHosts = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "hosts" && delayHosts) {
        delayHosts = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const restoredHost = host("h1", { label: "restored", connection: "tcp://restored:1" });
  const backup = backupWith({ hosts: [restoredHost] });

  // Label-only patch: must not overwrite restored connection metadata with the stale saved object.
  delayHosts = true;
  const relabeling = h.manager.update("h1", { label: "stale-label" });
  await started.promise;
  const restoringLabel = restoreBackup(h.services, backup);
  await tick();
  release.resolve();
  await Promise.all([relabeling, restoringLabel]);
  assert.deepEqual(await inner.get("hosts"), [restoredHost]);
  assert.equal((h.manager as any).connections.get("h1").saved.label, "restored");
  assert.equal(h.manager.hosts()[0].label, "restored");

  // Connection patch: restored connection must survive instead of reconnecting the stale saved host.
  delayHosts = true;
  const started2 = deferred();
  const release2 = deferred();
  const target2: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "hosts" && delayHosts) {
        delayHosts = false;
        started2.resolve();
        await release2.promise;
      }
      await inner.set(key, value);
    },
  };
  const h2 = createHarness(target2);
  await h2.load();
  delayHosts = true;
  const patching = h2.manager.update("h1", { connection: "tcp://stale-new:1" });
  await started2.promise;
  const restoringConnection = restoreBackup(h2.services, backup);
  await tick();
  release2.resolve();
  await Promise.all([patching, restoringConnection]);
  assert.deepEqual(await inner.get("hosts"), [restoredHost]);
  assert.equal((h2.manager as any).connections.get("h1").saved.connection, "tcp://restored:1");
  assert.equal(h2.manager.hosts()[0].label, "restored");
});

test("HostManager.remove during restore does not kill the restored connection", async () => {
  const inner = memoryStorage();
  const old = host("h1", { label: "old" });
  await inner.set("hosts", [old]);
  let delayHosts = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "hosts" && delayHosts) {
        delayHosts = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const restoredHost = host("h1", { label: "restored" });
  delayHosts = true;
  const removing = h.manager.remove("h1");
  await started.promise;
  const restoring = restoreBackup(h.services, backupWith({ hosts: [restoredHost] }));
  await tick();
  release.resolve();
  await Promise.all([removing, restoring]);
  assert.deepEqual(await inner.get("hosts"), [restoredHost]);
  assert.deepEqual(h.manager.hosts().map((x) => x.id), ["h1"]);
  assert.equal((h.manager as any).connections.get("h1").saved.label, "restored");
});

test("DELETE /api/hosts removes board and held/turn cleanup atomically with restore", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("h1", { label: "old" })]);
  await inner.set("boards", { groups: [], assign: {}, notes: { "h1:a1": "old note" }, order: {}, favorites: ["h1:a1"], controller: null, controllers: [] });
  await inner.set("held", { "h1:a1": [{ id: "old-held", text: "old", at: "2026-01-01T00:00:00Z" }] });
  await inner.set("turns", { "h1:a1": { startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:01:00Z" } });
  let delayBoards = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "boards" && delayBoards) {
        delayBoards = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const app = Fastify();
  await hostsRoutes(app, h.services as any);
  const restoredBoards = { groups: [], assign: {}, notes: { "h1:a1": "restored note" }, order: {}, favorites: ["h1:a1"], controller: null, controllers: [] };
  const restoredHeld = { "h1:a1": [{ id: "restored-held", text: "restored", at: "2026-12-18T00:00:00Z" }] };
  const restoredTurns = { "h1:a1": { startedAt: "2026-12-18T00:00:00Z", endedAt: "2026-12-18T00:01:00Z" } };
  const backup = backupWith({
    hosts: [host("h1", { label: "restored" })],
    boards: restoredBoards,
    held: restoredHeld,
    turns: restoredTurns,
  });
  delayBoards = true;
  const deleting = app.inject({ method: "DELETE", url: "/api/hosts/h1" });
  await started.promise;
  let restoreDone = false;
  const restoring = restoreBackup(h.services, backup).then(() => (restoreDone = true));
  await tick();
  assert.equal(restoreDone, false, "restore waits for the full delete cleanup");
  release.resolve();
  const response = await deleting;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((x) => x.id), ["h1"]);
  assert.equal((await inner.get<SavedHost[]>("hosts"))?.[0].label, "restored");
  assert.deepEqual(h.manager.hosts().map((x) => x.id), ["h1"]);
  assert.deepEqual(await inner.get("boards"), restoredBoards);
  assert.deepEqual(await inner.get("held"), restoredHeld);
  assert.deepEqual(await inner.get("turns"), restoredTurns);
  assert.equal(h.manager.held.list("h1", "a1")[0].id, "restored-held");
  assert.equal(h.manager.turns.get("h1", "a1")?.endedAt, restoredTurns["h1:a1"].endedAt);
  await app.close();
});

test("PUT /api/boards/controller is one operation relative to restore (favorite removal cannot be applied post-restore)", async () => {
  const inner = memoryStorage();
  await inner.set("boards", { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: null, controllers: [] });
  let delayBoards = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "boards" && delayBoards) {
        delayBoards = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const app = Fastify();
  await boardsRoutes(app, h.services as any);
  const restoredBoards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h2:a2"], controller: "h2:a2", controllers: ["h2:a2"] };
  delayBoards = true;
  const request = app.inject({ method: "PUT", url: "/api/boards/controller", payload: { hostId: "h1", agentId: "a1" } });
  await started.promise;
  const restoring = restoreBackup(h.services, backupWith({ boards: restoredBoards }));
  await tick();
  release.resolve();
  const response = await request;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.deepEqual(h.boards.get(), restoredBoards);
  assert.deepEqual(await inner.get("boards"), restoredBoards);
  await app.close();
});

test("DELETE /api/boards/controllers/:key is one operation relative to restore (restored pending/config survive)", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [], assign: {}, notes: {}, order: {}, favorites: [], controller: "h1:a1", controllers: ["h1:a1"] };
  await inner.set("boards", oldBoards);
  await inner.set("controllerState", { pending: [], log: [] });
  await inner.set("favoritesConfig", {
    notify: true,
    rules: [],
    scopes: {},
    routes: [{ from: "h1:a1", to: "h2:a2", kinds: { finished: true, error: true, permission: true } }],
  });
  let delayBoards = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "boards" && delayBoards) {
        delayBoards = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const app = Fastify();
  await boardsRoutes(app, h.services as any);
  const restoredBoards = { ...oldBoards, controller: "h1:a1", controllers: ["h1:a1"] };
  const restoredState = {
    pending: [{ id: "p-restored", op: { op: "stop", agent: 1 }, summary: "restored", at: "2026-12-18T00:00:00Z", from: "h1:a1" }],
    log: [],
  };
  const restoredConfig = {
    notify: true,
    rules: [],
    scopes: {},
    routes: [
      { from: "h1:a1", to: "h2:a2", kinds: { finished: true, error: true, permission: true } },
      { from: "h2:a2", to: "h1:a1", kinds: { finished: true, error: false, permission: false } },
    ],
  };
  delayBoards = true;
  const request = app.inject({ method: "DELETE", url: "/api/boards/controllers/h1:a1" });
  await started.promise;
  const restoring = restoreBackup(
    h.services,
    backupWith({ boards: restoredBoards, controllerState: restoredState, favoritesConfig: restoredConfig }),
  );
  await tick();
  release.resolve();
  const response = await request;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.deepEqual(h.controller.state().pending.map((p) => p.id), ["p-restored"]);
  assert.deepEqual(h.controller.getConfig().routes, restoredConfig.routes);
  assert.deepEqual(await inner.get("controllerState"), restoredState);
  assert.deepEqual(await inner.get("favoritesConfig"), restoredConfig);
  await app.close();
});

test("unfavorite route is one operation relative to restore (restored routes are not filtered post-restore)", async () => {
  const inner = memoryStorage();
  await inner.set("boards", { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: null, controllers: [] });
  await inner.set("favoritesConfig", {
    notify: true,
    rules: [],
    scopes: {},
    routes: [{ from: "h1:a1", to: "h2:a2", kinds: { finished: true, error: false, permission: false } }],
  });
  let delayBoards = false;
  const started = deferred();
  const release = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "boards" && delayBoards) {
        delayBoards = false;
        started.resolve();
        await release.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const app = Fastify();
  await boardsRoutes(app, h.services as any);
  const restoredBoards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h2:a2"], controller: null, controllers: [] };
  const restoredConfig = {
    notify: true,
    rules: [],
    scopes: {},
    routes: [{ from: "h1:a1", to: "h1:a3", kinds: { finished: true, error: true, permission: false } }],
  };
  delayBoards = true;
  const request = app.inject({ method: "PUT", url: "/api/hosts/h1/agents/a1/favorite", payload: { on: false } });
  await started.promise;
  const restoring = restoreBackup(h.services, backupWith({ boards: restoredBoards, favoritesConfig: restoredConfig }));
  await tick();
  release.resolve();
  const response = await request;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.deepEqual(h.boards.get(), restoredBoards);
  assert.deepEqual(h.controller.getConfig().routes, restoredConfig.routes);
  assert.deepEqual(await inner.get("favoritesConfig"), restoredConfig);
  await app.close();
});

test("restore reload failure rolls storage and all services back to the pre-restore state", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  await inner.set("boards", oldBoards);
  await inner.set("hosts", [host("old-host", { label: "old" })]);
  let boardGets = 0;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "boards") {
        boardGets += 1;
        if (boardGets === 2) throw new Error("transient db error during reload");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  await assert.rejects(
    restoreBackup(
      h.services,
      backupWith({
        boards: { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] },
        scratch: { text: "new key", at: "2026-12-18T00:00:00.000Z" },
      }),
    ),
    /transient db error during reload/,
  );
  assert.deepEqual(await inner.get("boards"), oldBoards);
  assert.deepEqual(h.boards.get(), oldBoards);
  assert.equal(await inner.get("scratch"), undefined, "a key first created by the failed import is removed");
  assert.deepEqual(h.manager.hosts().map((x) => x.id), ["old-host"], "hosts reconnect from the restored pre-import state");
  await h.boards.addGroup("next");
  const stored = await inner.get<{ groups: Array<{ id: string }> }>("boards");
  assert.deepEqual(stored?.groups.map((g) => g.id), ["old", stored!.groups[1].id]);
  assert.notEqual(stored?.groups[1].id, "restored");
});

test("restore preserves the reload error when host reconnect also fails", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  await inner.set("boards", oldBoards);
  let boardGets = 0;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "boards") {
        boardGets += 1;
        if (boardGets === 2) throw new Error("transient db error during reload");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  let startAttempts = 0;
  h.manager.start = async () => {
    startAttempts += 1;
    throw new Error("reconnect failed");
  };
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  try {
    await assert.rejects(
      restoreBackup(h.services, backupWith({ boards: { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] } })),
      (error: Error) => error.message === "transient db error during reload",
    );
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(startAttempts, 1);
  assert.ok(warnings.some((line) => /reconnect failed/.test(line) && /transient db error/.test(line)));
  assert.deepEqual(h.boards.get(), oldBoards);
  assert.deepEqual(await inner.get("boards"), oldBoards);
});
