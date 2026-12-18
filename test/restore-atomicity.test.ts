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
import { backupRoutes } from "../server/routes/backup.ts";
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

test("restore preserves the original error and fails closed when recovery reconnect fails", async () => {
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
  const closed = await h.gate.waitUntilOpen().then(
    () => null,
    (error: Error & { statusCode?: number; code?: string }) => error,
  );
  assert.equal(closed?.statusCode, 503);
  assert.equal(closed?.code, "restore_gate_closed");
  assert.equal(h.gate.runIfOpen(() => "write"), null);
  assert.deepEqual(h.manager.hosts(), []);
});

test("host reconnect failure triggers one recovery reload including HostStore and reconnects restored hosts", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  await inner.set("boards", oldBoards);
  await inner.set("hosts", [host("old-host")]);
  let hostGets = 0;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "hosts") {
        hostGets += 1;
        // initial start=1, import previous=2, reloadServices HostStore=3, first reconnect=4.
        if (hostGets === 4) throw new Error("transient hosts read failure during reconnect");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  const restoredHost = host("restored-host", { label: "restored" });
  const error = await restoreBackup(h.services, backupWith({ hosts: [restoredHost] })).then(
    () => null,
    (failure: Error) => failure,
  );
  assert.equal(error?.message, "transient hosts read failure during reconnect");
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((item) => item.id), ["restored-host"]);
  assert.deepEqual(h.store.list().map((item) => item.id), ["restored-host"], "HostStore memory matches restored storage");
  assert.deepEqual(h.manager.hosts().map((item) => item.id), ["restored-host"], "recovery reconnected restored hosts");
  assert.deepEqual([...(h.manager as any).connections.keys()], ["restored-host"]);
  // The gate opens with consistent memory, so the next host write preserves the restored list.
  const added = await h.manager.add({ label: "next", connection: "tcp://next:1" });
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((item) => item.id), ["restored-host", added.id]);
});

test("restore drains an in-flight auto-approve rule removal before invalidating and reconciles on import failure", async () => {
  const inner = memoryStorage();
  const rule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-01-01T00:00:00.000Z" };
  await inner.set("autoApprove", [rule]);
  await inner.set("hosts", [host("h1")]);
  const startedWrite = deferred();
  const releaseWrite = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "autoApprove") {
        startedWrite.resolve();
        await releaseWrite.promise;
      }
      if (key === "hosts" && Array.isArray(value) && (value as SavedHost[]).some((item) => item.id === "fail")) {
        throw new Error("import hosts write failed");
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const removing = h.autoApprover.remove("r1");
  await startedWrite.promise;
  const restoring = restoreBackup(h.services, backupWith({ hosts: [host("fail")] }));
  await tick();
  releaseWrite.resolve();
  const removeOutcome = await removing.then(
    () => ({ ok: true as const }),
    (error: Error) => ({ ok: false as const, error }),
  );
  const restoreOutcome = await restoring.then(
    () => ({ ok: true as const }),
    (error: Error) => ({ ok: false as const, error }),
  );
  assert.equal(removeOutcome.ok, true, "the committed rule removal returns success instead of a restore-cancelled 409");
  assert.equal(restoreOutcome.ok, false);
  assert.match(restoreOutcome.ok ? "" : restoreOutcome.error.message, /import hosts write failed/);
  assert.deepEqual(await inner.get("autoApprove"), []);
  assert.deepEqual(h.autoApprover.list().rules, [], "reconciliation removed the stale deleted rule from memory");

  const approved: string[] = [];
  const approvedNotice = deferred();
  (h.manager as any).agents = () => [
    {
      id: "a1",
      hostId: "h1",
      title: "Agent",
      status: "idle",
      pendingPermissions: [{ id: "p1", kind: "tool", name: "Read", input: { file_path: "/x" } }],
      archivedAt: null,
    },
  ];
  (h.manager as any).api = () => ({
    agents: {
      ref: () => ({
        respondToPermission: async (body: { requestId: string }) => {
          approved.push(body.requestId);
          approvedNotice.resolve();
        },
      }),
    },
  });
  h.manager.emit("agent", (h.manager as any).agents()[0]);
  await Promise.race([approvedNotice.promise, new Promise((resolve) => setTimeout(resolve, 20))]);
  assert.deepEqual(approved, [], "the deleted auto-approve rule is no longer enforced in memory");
});

test("import rollback failure reloads services from actual storage before reopening writes", async () => {
  const inner = memoryStorage();
  const oldNotes = [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }];
  const restoredNotes = [{ id: "restored-note", title: "Restored", body: "restored", pinned: false, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z" }];
  const oldAutomation = { usageAlert: { enabled: true, threshold: 90 }, schedules: [], snippets: [], timeZone: "Asia/Seoul" };
  const restoredAutomation = { ...oldAutomation, usageAlert: { enabled: true, threshold: 80 } };
  await inner.set("records-notes", oldNotes);
  await inner.set("automation", oldAutomation);
  await inner.set("hosts", [host("old")]);
  let noteSets = 0;
  const target: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "records-notes") {
        noteSets += 1;
        if (noteSets === 2) throw new Error("rollback notes write failed");
        await inner.set(key, value);
        return;
      }
      if (key === "automation" && noteSets >= 1) throw new Error("import automation write failed");
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const error = await restoreBackup(h.services, backupWith({ "records-notes": restoredNotes, automation: restoredAutomation })).then(
    () => null,
    (failure: Error) => failure,
  );
  assert.ok(error, "the restore rejects when both import and rollback fail");
  assert.equal((error as any).rollbackFailed, true);
  assert.deepEqual((error as any).possiblyModifiedKeys, ["records-notes"]);
  assert.match(error.message, /되돌리지 못했습니다/);
  assert.deepEqual(h.records.list("notes").map((note) => note.id), ["restored-note"], "memory reloads the storage that actually remains");
  assert.deepEqual((await inner.get<any[]>("records-notes"))?.map((note) => note.id), ["restored-note"]);
  assert.deepEqual(h.manager.hosts().map((item) => item.id), ["old"], "hosts reconnect against reconciled state");
  const added = await h.records.addNote({ body: "after failed restore" });
  const stored = await inner.get<any[]>("records-notes");
  assert.ok(stored?.some((note) => note.id === "restored-note"), "the next write does not destroy the partially restored notes");
  assert.ok(stored?.some((note) => note.id === added.id));
});

test("reload-triggered rollback failure keeps structured fields when the reload error is not an object", async () => {
  const inner = memoryStorage();
  const oldNotes = [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }];
  const restoredNotes = [{ id: "restored-note", title: "Restored", body: "restored", pinned: false, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z" }];
  await inner.set("records-notes", oldNotes);
  await inner.set("hosts", [host("old")]);
  let noteSets = 0;
  const target: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "records-notes") {
        noteSets += 1;
        if (noteSets === 2) throw new Error("rollback notes write failed");
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  h.services.autoApprover.reload = async () => {
    throw "primitive reload failure";
  };
  const error = await restoreBackup(h.services, backupWith({ "records-notes": restoredNotes })).then(
    () => null,
    (failure: unknown) => failure,
  );
  assert.ok(error instanceof Error, "a structured Error is constructed for non-object reload errors");
  const structured = error as Error & {
    code?: string;
    rollbackFailed?: boolean;
    failedKeys?: string[];
    cause?: unknown;
    detail?: { failedKeys?: string[] };
  };
  assert.equal(structured.code, "restore_rollback_failed");
  assert.equal(structured.rollbackFailed, true);
  assert.deepEqual(structured.failedKeys, ["records-notes"]);
  assert.deepEqual(structured.detail?.failedKeys, ["records-notes"]);
  assert.equal(structured.cause, "primitive reload failure");
  assert.match(structured.message, /primitive reload failure/);
  assert.match(structured.message, /rollback notes write failed/);
  assert.deepEqual(await inner.get("records-notes"), restoredNotes);
});

test("single recovery reload failure fails closed permanently instead of retrying", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  const restoredBoards = { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] };
  const oldNotes = [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }];
  const restoredNotes = [{ id: "restored-note", title: "Restored", body: "restored", pinned: false, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z" }];
  await inner.set("boards", oldBoards);
  await inner.set("records-notes", oldNotes);
  await inner.set("hosts", [host("old-host")]);
  let controllerGets = 0;
  let boardGets = 0;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "controllerState") {
        controllerGets += 1;
        if (controllerGets === 2) throw new Error("first reload fail at controllerState");
      }
      if (key === "boards") {
        boardGets += 1;
        // initial load=1, import previous=2, first reload=3, the single recovery reload=4 fails.
        if (boardGets === 4) throw new Error("recovery reload fail at boards");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  const error = await restoreBackup(h.services, backupWith({ boards: restoredBoards, "records-notes": restoredNotes })).then(
    () => null,
    (failure: Error) => failure,
  );
  assert.equal(error?.message, "first reload fail at controllerState");
  assert.equal(boardGets, 4, "only one recovery reload is attempted");
  assert.deepEqual(h.manager.hosts(), [], "hosts stay stopped after fail-closed");
  assert.equal(h.gate.runIfOpen(() => "write"), null, "non-blocking persistence is dropped");
  const writeError = await h.boards.addGroup("after-failed-restore").then(
    () => null,
    (failure: Error & { statusCode?: number; code?: string }) => failure,
  );
  assert.equal(writeError?.statusCode, 503);
  assert.equal(writeError?.code, "restore_gate_closed");
  assert.deepEqual(await inner.get("boards"), oldBoards, "no divergent write reaches storage");
});

test("persistent recovery failure fails closed: gate rejects mutating work with 503", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  const restoredBoards = { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] };
  await inner.set("boards", oldBoards);
  await inner.set("hosts", [host("old-host")]);
  let controllerGets = 0;
  let boardGets = 0;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "controllerState") {
        controllerGets += 1;
        if (controllerGets === 2) throw new Error("first reload fail at controllerState");
      }
      if (key === "boards") {
        boardGets += 1;
        // initial load=1, import previous=2, first reload=3, the single recovery reload fails.
        if (boardGets >= 4) throw new Error("persistent boards read failure");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  const error = await restoreBackup(h.services, backupWith({ boards: restoredBoards })).then(
    () => null,
    (failure: Error) => failure,
  );
  assert.ok(error);
  assert.equal(error.message, "first reload fail at controllerState");
  assert.deepEqual(h.manager.hosts(), [], "hosts are not reconnected when memory/storage consistency is unknown");
  assert.equal(h.gate.runIfOpen(() => "write"), null, "non-blocking persistence is dropped");
  const writeError = await h.boards.addGroup("blocked-after-failed-restore").then(
    () => null,
    (failure: Error & { statusCode?: number; code?: string }) => failure,
  );
  assert.equal(writeError?.statusCode, 503);
  assert.equal(writeError?.code, "restore_gate_closed");
  const openError = await h.gate.waitUntilOpen().then(
    () => null,
    (failure: Error & { statusCode?: number; code?: string }) => failure,
  );
  assert.equal(openError?.statusCode, 503);
  assert.equal(openError?.code, "restore_gate_closed");
  const runError = await h.gate.run(() => "never").then(
    () => null,
    (failure: Error & { statusCode?: number; code?: string }) => failure,
  );
  assert.equal(runError?.statusCode, 503);
  assert.equal(runError?.code, "restore_gate_closed");
  assert.deepEqual(await inner.get("boards"), oldBoards, "no divergent write reaches storage");
});

test("favorite action route drains with restore and commits its log before restore reloads", async () => {
  const inner = memoryStorage();
  const boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: "h1:a1", controllers: ["h1:a1"] };
  const pending = [{ id: "p1", op: { op: "stop", agent: 1 }, summary: "stop fav", at: "2026-01-01T00:00:00Z", from: "h1:a1" }];
  await inner.set("boards", boards);
  await inner.set("controllerState", { pending, log: [] });
  await inner.set("hosts", [host("h1")]);
  const h = createHarness(inner);
  await h.load();
  const stopStarted = deferred();
  const releaseStop = deferred();
  let stopCalls = 0;
  (h.manager as any).agents = () => [{ id: "a1", hostId: "h1", title: "Fav", status: "idle", pendingPermissions: [], archivedAt: null, provider: "x", rewind: {} }];
  (h.manager as any).controlAgent = async () => {
    stopCalls += 1;
    stopStarted.resolve();
    await releaseStop.promise;
  };
  const app = Fastify();
  await boardsRoutes(app, h.services as any);
  const responsePromise = app.inject({ method: "POST", url: "/api/favorites/actions/p1", payload: { run: true } });
  await stopStarted.promise;
  let restoreDone = false;
  const restoring = restoreBackup(h.services, backupWith({ settings: { notify: { permission: false } } })).then(() => (restoreDone = true));
  await tick();
  assert.equal(restoreDone, false, "restore waits for the in-flight action decision");
  releaseStop.resolve();
  const response = await responsePromise;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().result, "멈춤");
  assert.equal(stopCalls, 1);
  assert.deepEqual(h.controller.state().pending, []);
  assert.equal(h.controller.state().log.length, 1);
  const stored = await inner.get<{ pending: unknown[]; log: Array<{ result: string }> }>("controllerState");
  assert.deepEqual(stored?.pending, []);
  assert.equal(stored?.log.length, 1);
  assert.equal(stored?.log[0].result, "멈춤");
  await app.close();
});

test("batch favorite actions route is one atomic gated operation relative to restore", async () => {
  const inner = memoryStorage();
  const boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: "h1:a1", controllers: ["h1:a1"] };
  const pending = [
    { id: "p1", op: { op: "stop", agent: 1 }, summary: "stop 1", at: "2026-01-01T00:00:00Z", from: "h1:a1" },
    { id: "p2", op: { op: "stop", agent: 1 }, summary: "stop 2", at: "2026-01-01T00:00:01Z", from: "h1:a1" },
  ];
  await inner.set("boards", boards);
  await inner.set("controllerState", { pending, log: [] });
  await inner.set("hosts", [host("h1")]);
  const h = createHarness(inner);
  await h.load();
  const started = [deferred(), deferred()];
  const releases = [deferred(), deferred()];
  let controlCalls = 0;
  (h.manager as any).agents = () => [{ id: "a1", hostId: "h1", title: "Fav", status: "idle", pendingPermissions: [], archivedAt: null, provider: "x", rewind: {} }];
  (h.manager as any).connection = () => ({ send: async () => ({ queued: false }) });
  (h.manager as any).controlAgent = async () => {
    const index = controlCalls++;
    started[index]?.resolve();
    await releases[index]?.promise;
  };
  const app = Fastify();
  await boardsRoutes(app, h.services as any);
  const responsePromise = app.inject({ method: "POST", url: "/api/favorites/actions", payload: { run: true } });
  await started[0].promise;
  let restoreDone = false;
  const restoring = restoreBackup(h.services, backupWith({ settings: { notify: { permission: false } } })).then(() => (restoreDone = true));
  await tick();
  assert.equal(restoreDone, false, "restore waits for the first batch item");
  releases[0].resolve();
  await started[1].promise;
  await tick();
  assert.equal(restoreDone, false, "restore stays blocked through the rest of the batch instead of straddling it");
  releases[1].resolve();
  const response = await responsePromise;
  await restoring;
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().count, 2);
  assert.equal(controlCalls, 2);
  assert.deepEqual(h.controller.state().pending, []);
  assert.equal(h.controller.state().log.length, 2);
  const stored = await inner.get<{ pending: unknown[]; log: unknown[] }>("controllerState");
  assert.deepEqual(stored?.pending, []);
  assert.equal(stored?.log.length, 2);
  await app.close();
});

test("direct controller decision invoked during a blocking restore waits and acts on restored state", async () => {
  const inner = memoryStorage();
  const boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: "h1:a1", controllers: ["h1:a1"] };
  const oldPending = [{ id: "p-old", op: { op: "stop", agent: 1 }, summary: "old", at: "2026-01-01T00:00:00Z", from: "h1:a1" }];
  const restoredPending = [{ id: "p-restored", op: { op: "stop", agent: 1 }, summary: "restored", at: "2026-12-18T00:00:00Z", from: "h1:a1" }];
  await inner.set("boards", boards);
  await inner.set("controllerState", { pending: oldPending, log: [] });
  await inner.set("hosts", [host("h1")]);
  const settingsWriteStarted = deferred();
  const releaseSettingsWrite = deferred();
  let delaySettings = false;
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (delaySettings && key === "settings") {
        settingsWriteStarted.resolve();
        await releaseSettingsWrite.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  let stopCalls = 0;
  (h.manager as any).agents = () => [{ id: "a1", hostId: "h1", title: "Fav", status: "idle", pendingPermissions: [], archivedAt: null, provider: "x", rewind: {} }];
  (h.manager as any).controlAgent = async () => {
    stopCalls += 1;
  };
  delaySettings = true;
  const restoring = restoreBackup(
    h.services,
    backupWith({
      settings: { notify: { permission: false } },
      controllerState: { pending: restoredPending, log: [] },
    }),
  );
  await settingsWriteStarted.promise;
  let decisionSettled = false;
  const decision = h.controller.decide("p-old", true).then(
    (result) => {
      decisionSettled = true;
      return { ok: true as const, result };
    },
    (error: Error & { statusCode?: number }) => {
      decisionSettled = true;
      return { ok: false as const, error };
    },
  );
  await tick();
  assert.equal(decisionSettled, false, "decide waits for the blocking restore");
  assert.equal(stopCalls, 0, "no host side effect happens during restore");
  releaseSettingsWrite.resolve();
  await restoring;
  const outcome = await decision;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok ? 0 : outcome.error.statusCode, 404);
  assert.equal(stopCalls, 0);
  assert.deepEqual(h.controller.state().pending.map((item) => item.id), ["p-restored"]);
});

test("controller process with an auto-allowed write op is one gated operation relative to restore", async () => {
  const inner = memoryStorage();
  const boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: "h1:ctrl", controllers: ["h1:ctrl"] };
  await inner.set("boards", boards);
  await inner.set("controllerState", { pending: [], log: [] });
  await inner.set("hosts", [host("h1")]);
  const h = createHarness(inner);
  await h.load();
  const reply = '준비됐습니다.\n```hub\n{"op":"stop","agent":1}\n```';
  (h.manager as any).agents = () => [{ id: "a1", hostId: "h1", title: "Fav", status: "idle", pendingPermissions: [], archivedAt: null, provider: "x", rewind: {} }];
  (h.manager as any).connection = () => ({
    send: async () => ({ queued: false }),
    api: {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                { timestamp: "t1", item: { type: "user_message", text: "상태 확인" } },
                { timestamp: "t2", item: { type: "assistant_message", text: reply } },
              ],
            }),
          },
        }),
      },
    },
  });
  const stopStarted = deferred();
  const releaseStop = deferred();
  let stopCalls = 0;
  (h.manager as any).controlAgent = async () => {
    stopCalls += 1;
    stopStarted.resolve();
    await releaseStop.promise;
  };
  await h.controller.setConfig({ rules: [{ id: "r1", op: "stop", agent: "h1:a1", from: "h1:ctrl" }] });
  const processing = h.controller.process("h1:ctrl");
  await stopStarted.promise;
  let restoreDone = false;
  const restoring = restoreBackup(h.services, backupWith({ settings: { notify: { permission: false } } })).then(() => (restoreDone = true));
  await tick();
  assert.equal(restoreDone, false, "restore waits for the whole controller process operation");
  releaseStop.resolve();
  await processing;
  await restoring;
  assert.equal(stopCalls, 1);
  assert.equal(h.controller.state().log.length, 1);
  assert.equal(h.controller.state().log[0].by, "rule");
  assert.equal(h.controller.state().log[0].result, "멈춤");
  const stored = await inner.get<{ log: Array<{ result: string }> }>("controllerState");
  assert.equal(stored?.log.length, 1);
  assert.equal(stored?.log[0].result, "멈춤");
});

test("GET /api/backup waits for an in-flight restore and exports one consistent snapshot", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  const restoredBoards = { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] };
  const oldNotes = [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }];
  const restoredNotes = [{ id: "restored-note", title: "Restored", body: "restored", pinned: false, createdAt: "2026-12-18T00:00:00Z", updatedAt: "2026-12-18T00:00:00Z" }];
  await inner.set("hosts", [host("old-host")]);
  await inner.set("boards", oldBoards);
  await inner.set("records-notes", oldNotes);
  let delayBoards = false;
  const boardsWriteStarted = deferred();
  const releaseBoardsWrite = deferred();
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (delayBoards && key === "boards") {
        boardsWriteStarted.resolve();
        await releaseBoardsWrite.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const app = Fastify();
  await backupRoutes(app, { storage: target, gate: h.gate } as any);
  delayBoards = true;
  const restoring = restoreBackup(
    h.services,
    backupWith({ hosts: [host("restored-host")], boards: restoredBoards, "records-notes": restoredNotes }),
  );
  await boardsWriteStarted.promise;
  let downloaded: Awaited<ReturnType<typeof app.inject>> | null = null;
  const downloadPromise = app.inject({ method: "GET", url: "/api/backup" }).then((response) => {
    downloaded = response;
    return response;
  });
  await tick();
  assert.equal(downloaded, null, "backup export waits for the restore to finish");
  releaseBoardsWrite.resolve();
  await restoring;
  const response = await downloadPromise;
  assert.equal(response.statusCode, 200);
  const backup = response.json();
  assert.deepEqual(backup.data.hosts.map((item: { id: string }) => item.id), ["restored-host"]);
  assert.deepEqual(backup.data.boards.groups.map((group: { id: string }) => group.id), ["restored"]);
  assert.deepEqual(backup.data["records-notes"].map((note: { id: string }) => note.id), ["restored-note"]);
  await app.close();
});

test("in-flight usage alert is pushed before restore invalidates automation state", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("h1")]);
  const sentWriteStarted = deferred();
  const releaseSentWrite = deferred();
  let delaySent = false;
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (delaySent && key === "automation-sent") {
        sentWriteStarted.resolve();
        await releaseSentWrite.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const pushes: Array<{ title: string }> = [];
  const hooks = (h.automation as any).hooks;
  hooks.usage = async () => [
    {
      label: "H",
      providers: [
        {
          providerId: "claude",
          displayName: "Claude",
          windows: [{ label: "Session", usedPct: 95, resetsAt: "2026-12-18T10:30:00.000Z" }],
        },
      ],
    },
  ];
  hooks.push = async (payload: { title: string }) => {
    pushes.push(payload);
  };
  delaySent = true;
  const checking = h.automation.checkUsage();
  await sentWriteStarted.promise;
  const restoring = restoreBackup(h.services, backupWith({ settings: { notify: { permission: false } } }));
  await tick();
  releaseSentWrite.resolve();
  const [hits] = await Promise.all([checking, restoring]);
  assert.equal(hits.length, 1);
  assert.equal(pushes.length, 1, "the alert matching the persisted sent window was delivered");
  assert.deepEqual(await inner.get("automation-sent"), { "claude|Claude|Session": "2026-12-18T10" });
});

test("restore gate counts a fire-and-forget nested run so it cannot outlive the outer drain", async () => {
  const gate = new RestoreGate();
  const nestedStarted = deferred();
  const releaseNested = deferred();
  const outer = gate.run(async () => {
    void gate.run(async () => {
      nestedStarted.resolve();
      await releaseNested.promise;
    });
  });
  await nestedStarted.promise;
  await outer;
  let exclusiveDone = false;
  const exclusive = gate.exclusive(async () => {
    exclusiveDone = true;
  });
  await tick();
  assert.equal(exclusiveDone, false, "the nested operation keeps the drain open even after the outer call returned");
  releaseNested.resolve();
  await exclusive;
  assert.equal(exclusiveDone, true);
});

test("fail-closed gate rejects subsequent and queued restores without reconnecting hosts", async () => {
  const inner = memoryStorage();
  const oldBoards = { groups: [{ id: "old", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  const restoredBoards = { ...oldBoards, groups: [{ id: "restored", name: "restored", color: "green" }] };
  await inner.set("boards", oldBoards);
  await inner.set("hosts", [host("old-host")]);
  let controllerGets = 0;
  let boardGets = 0;
  let failBoards = true;
  const target: Storage = {
    kind: "faulty",
    get: async <T>(key: string) => {
      if (key === "controllerState") {
        controllerGets += 1;
        // initial load=1, first reload=2 fails once.
        if (controllerGets === 2) throw new Error("first reload fail at controllerState");
      }
      if (key === "boards") {
        boardGets += 1;
        // initial load=1, import previous=2, first reload=3 succeeds, the single recovery reload >=4 fails.
        if (failBoards && boardGets >= 4) throw new Error("persistent boards read failure");
      }
      return inner.get<T>(key);
    },
    set: (key, value) => inner.set(key, value),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const h = createHarness(target);
  await h.load();
  const spawnedBefore = h.spawned.length;

  const first = restoreBackup(h.services, backupWith({ boards: restoredBoards })).then(
    () => null,
    (failure: Error) => failure,
  );
  // The first restore synchronously owns the exclusive gate, so this one queues behind it.
  const queued = restoreBackup(h.services, backupWith({ boards: restoredBoards })).then(
    () => null,
    (failure: Error) => failure,
  );
  const [firstError, queuedError] = await Promise.all([first, queued]);
  assert.equal(firstError?.message, "first reload fail at controllerState");
  assert.ok(queuedError, "queued restore is rejected instead of running");
  assert.equal((queuedError as any).code, "restore_gate_closed");
  assert.match(queuedError!.message, /closed/i);
  assert.equal(h.spawned.length, spawnedBefore, "neither failed nor queued restore reconnected hosts");
  assert.deepEqual(h.manager.hosts(), []);
  assert.equal(h.gate.runIfOpen(() => "write"), null);

  // Even after storage recovers, a retry restore cannot run while the gate is closed.
  failBoards = false;
  const retryError = await restoreBackup(h.services, backupWith({ boards: restoredBoards })).then(
    () => null,
    (failure: Error) => failure,
  );
  assert.equal((retryError as any)?.code, "restore_gate_closed");
  assert.equal(h.spawned.length, spawnedBefore, "retry restore did not start hosts");
  assert.deepEqual(h.manager.hosts(), []);
  assert.equal(h.gate.runIfOpen(() => "write"), null);
});

test("restore drains an in-flight auto-approval response and its log commit before invalidating", async () => {
  const inner = memoryStorage();
  await inner.set("autoApprove", [{ id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-01-01T00:00:00Z" }]);
  await inner.set("autoApproveLog", []);
  const h = createHarness(inner);
  await h.load();

  const stopStarted = deferred();
  const releaseStop = deferred();
  h.manager.stop = async () => {
    stopStarted.resolve();
    await releaseStop.promise;
  };
  const responses: unknown[] = [];
  const respondStarted = deferred();
  const releaseRespond = deferred();
  (h.manager as any).api = () => ({
    agents: {
      ref: () => ({
        respondToPermission: async (body: unknown) => {
          responses.push(body);
          respondStarted.resolve();
          await releaseRespond.promise;
        },
      }),
    },
  });
  h.manager.emit("agent", {
    id: "a1",
    hostId: "h1",
    title: "Agent",
    status: "idle",
    pendingPermissions: [{ id: "p1", kind: "tool", name: "Read", input: { file_path: "/x" } }],
    archivedAt: null,
  } as any);
  await respondStarted.promise;

  const restoring = restoreBackup(h.services, backupWith({ settings: { notify: { permission: false, finished: true, error: true, updates: true } } }));
  await stopStarted.promise;
  // The daemon RPC grants permission while restore is already stopping hosts.
  releaseRespond.resolve();
  await tick();
  assert.equal(h.autoApprover.list().log.length, 1, "approval log is committed before restart invalidation");
  assert.equal((await inner.get<unknown[]>("autoApproveLog"))?.length, 1);
  releaseStop.resolve();
  await restoring;
  assert.equal(responses.length, 1);
  assert.equal(h.autoApprover.list().log.length, 1);
  assert.deepEqual((await inner.get<any[]>("autoApproveLog"))?.map((entry) => entry.summary), ["/x"]);
});

test("auto-approver retry timers do not start an approval while the restore gate is blocking", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [{ id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-01-01T00:00:00Z" }]);
  await storage.set("autoApproveLog", []);
  const gate = new RestoreGate();
  const agent = {
    id: "a1",
    hostId: "h1",
    title: "Agent",
    status: "idle",
    pendingPermissions: [{ id: "p1", kind: "tool", name: "Read", input: { file_path: "/x" } }],
    archivedAt: null,
  } as any;
  let calls = 0;
  const firstFailed = deferred();
  const secondApproved = deferred();
  const manager = {
    on() {},
    agents: () => [agent],
    api: () => ({
      agents: {
        ref: () => ({
          respondToPermission: async () => {
            calls += 1;
            if (calls === 1) {
              firstFailed.resolve();
              throw new Error("temporary daemon error");
            }
            secondApproved.resolve();
          },
        }),
      },
    }),
  } as any;
  const boards = { get: () => ({ groups: [], assign: {} }) } as any;
  const approver = new AutoApprover(storage, manager, boards, () => {}, { gate, retryBaseMs: 10, retryMaxMs: 10 });
  await approver.start();
  await firstFailed.promise;
  await tick();

  const entered = deferred();
  const release = deferred();
  const exclusive = gate.exclusive(async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 1, "the retry stays gated while restore owns storage");
  release.resolve();
  await exclusive;
  await secondApproved.promise;
  await tick();
  assert.equal(calls, 2);
  assert.equal(approver.list().log.length, 1);
});

test("controller.process queued during restore ignores a controller key changed by the restore", async () => {
  const inner = memoryStorage();
  const boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: ["h1:a1"], controller: "h1:old", controllers: ["h1:old"] };
  await inner.set("boards", boards);
  await inner.set("controllerState", { pending: [], log: [] });
  await inner.set("favoritesConfig", { notify: true, rules: [], scopes: {}, routes: [] });
  const settingsStarted = deferred();
  const releaseSettings = deferred();
  let delaySettings = false;
  const target: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "settings" && delaySettings) {
        delaySettings = false;
        settingsStarted.resolve();
        await releaseSettings.promise;
      }
      await inner.set(key, value);
    },
  };
  const h = createHarness(target);
  await h.load();
  const reply = 'old reply\n```hub\n{"op":"stop","agent":1}\n```';
  (h.manager as any).agents = () => [{ id: "a1", hostId: "h1", title: "Fav", status: "idle", pendingPermissions: [], archivedAt: null }];
  (h.manager as any).connection = () => ({
    send: async () => ({ queued: false }),
    api: {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                { timestamp: "t1", item: { type: "user_message", text: "old" } },
                { timestamp: "t2", item: { type: "assistant_message", text: reply } },
              ],
            }),
          },
        }),
      },
    },
  });
  let stopCalls = 0;
  (h.manager as any).controlAgent = async () => {
    stopCalls += 1;
  };
  const restoredBoards = { ...boards, controller: "h1:new", controllers: ["h1:new"] };
  delaySettings = true;
  const restoring = restoreBackup(
    h.services,
    backupWith({
      boards: restoredBoards,
      settings: { notify: { permission: false, finished: true, error: true, updates: true } },
      controllerState: { pending: [], log: [] },
    }),
  );
  await settingsStarted.promise;
  const processPromise = h.controller.process("h1:old");
  await tick();
  releaseSettings.resolve();
  await restoring;
  await processPromise;
  assert.equal(stopCalls, 0, "stale pre-restore controller key does not execute restored side effects");
  assert.deepEqual(h.controller.state().pending, []);
  assert.deepEqual(h.controller.state().log, []);
});

test("controller event process and report failures are caught and reported without unhandled rejections", async () => {
  const inner = memoryStorage();
  await inner.set("boards", { groups: [], assign: {}, notes: {}, order: {}, favorites: [], controller: "h1:ctrl", controllers: ["h1:ctrl"] });
  await inner.set("favoritesConfig", { notify: true, rules: [], scopes: {}, routes: [] });
  const h = createHarness(inner);
  await h.load();
  const warnings: string[] = [];
  (h.controller as any).warn = (msg: string) => warnings.push(msg);
  const reply = 'ok\n```hub\n{"op":"status"}\n```';
  (h.manager as any).connection = () => ({
    send: async () => {
      throw new Error("report send failed");
    },
    api: {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              entries: [
                { timestamp: "t1", item: { type: "user_message", text: "hello" } },
                { timestamp: "t2", item: { type: "assistant_message", text: reply } },
              ],
            }),
          },
        }),
      },
    },
  });
  await h.controller.process("h1:ctrl");
  assert.ok(warnings.some((warning) => /controller report failed/.test(warning)));

  warnings.length = 0;
  (h.manager as any).connection = () => {
    throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
  };
  h.controller.start();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    h.manager.emit("agent", { id: "ctrl", hostId: "h1", status: "running", pendingPermissions: [], archivedAt: null } as any);
    h.manager.emit("agent", { id: "ctrl", hostId: "h1", status: "idle", pendingPermissions: [], archivedAt: null } as any);
    await tick();
    await tick();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.ok(warnings.some((warning) => /controller process failed/.test(warning)));
});
