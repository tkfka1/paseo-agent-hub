import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fsPromises } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import Fastify from "fastify";
import { FavoritesController } from "../server/controller.ts";
import { BoardStore } from "../server/boards.ts";
import { Notifier } from "../server/notify.ts";
import { HostManager } from "../server/hostManager.ts";
import { HostStore, type SavedHost } from "../server/store.ts";
import { RecordStore } from "../server/records.ts";
import { ThumbStore } from "../server/thumbs.ts";
import { Automation } from "../server/automation.ts";
import { AutoApprover } from "../server/autoapprove.ts";
import { RestoreGate } from "../server/restoreGate.ts";
import { boardsRoutes } from "../server/routes/boards.ts";
import { openStorage, type Storage } from "../server/storage.ts";
import type { AgentView } from "../server/views.ts";
import { memoryStorage } from "./helpers.ts";
import { faultyStorage } from "./faultStorage.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function committedFaulty(inner: Storage, shouldFail: (key: string) => boolean = () => true) {
  const storage: Storage = {
    kind: "committed-faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      await inner.set(key, value);
      if (shouldFail(key)) throw Object.assign(new Error(`directory sync failed for ${key}`), { committed: true });
    },
  };
  return storage;
}

function delayedWrites(inner: Storage, key: string) {
  let delay = false;
  let startedResolve!: () => void;
  let releaseResolve!: () => void;
  let started = new Promise<void>((resolve) => (startedResolve = resolve));
  let release = new Promise<void>((resolve) => (releaseResolve = resolve));
  const storage: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (name, value) => {
      if (name === key && delay) {
        delay = false;
        startedResolve();
        await release;
      }
      await inner.set(name, value);
    },
  };
  return {
    storage,
    arm() {
      delay = true;
      started = new Promise<void>((resolve) => (startedResolve = resolve));
      release = new Promise<void>((resolve) => (releaseResolve = resolve));
    },
    started: () => started,
    release: () => releaseResolve(),
  };
}

function pushSubscription(endpoint: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

function stubPushResponses(statusByHost: Record<string, number>) {
  const original = https.request;
  (https as any).request = (_options: any, callback: (response: any) => void) => {
    const request = new EventEmitter() as any;
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter() as any;
      response.statusCode = statusByHost[_options.hostname] ?? 201;
      response.headers = {};
      setImmediate(() => {
        callback(response);
        response.emit("end");
      });
    };
    return request;
  };
  return () => {
    (https as any).request = original;
  };
}

test("FavoritesController.setConfig serializes overlapping updates and commits memory on committed errors", async () => {
  const inner = memoryStorage();
  const delayed = delayedWrites(inner, "favoritesConfig");
  const boards = new BoardStore(delayed.storage);
  await boards.load();
  const manager = { on() {}, agents: () => [], hosts: () => [] } as any;
  let changes = 0;
  const controller = new FavoritesController(manager, boards, () => changes++, delayed.storage);
  await controller.load();
  delayed.arm();
  const first = controller.setConfig({ notify: false });
  const second = controller.setConfig({ scopes: { "h:a": { wiki: ["doc"] } } });
  await delayed.started();
  delayed.release();
  await Promise.all([first, second]);
  const expected = { notify: false, scopes: { "h:a": { wiki: ["doc"] } } };
  assert.equal(controller.getConfig().notify, expected.notify);
  assert.deepEqual(controller.getConfig().scopes, expected.scopes);
  const stored = await inner.get<any>("favoritesConfig");
  assert.equal(stored.notify, expected.notify);
  assert.deepEqual(stored.scopes, expected.scopes);
  assert.equal(changes, 2);

  const innerCommitted = memoryStorage();
  const storage = committedFaulty(innerCommitted, (key) => key === "favoritesConfig");
  const warnings: string[] = [];
  const controller2 = new FavoritesController(
    manager,
    new BoardStore(storage),
    () => changes++,
    storage,
    undefined,
    new RestoreGate(),
    (msg) => warnings.push(msg),
  );
  await controller2.load();
  const committed = await controller2.setConfig({ notify: false });
  assert.equal(committed.notify, false);
  assert.equal(controller2.getConfig().notify, false);
  assert.equal((await innerCommitted.get<any>("favoritesConfig"))?.notify, false);
  assert.ok(warnings.some((warning) => /committed/.test(warning)));
});

test("Notifier subscribe/unsubscribe serialize overlapping updates and handle committed errors", async () => {
  const inner = memoryStorage();
  const delayed = delayedWrites(inner, "push");
  const notifier = new Notifier(delayed.storage, (id) => id, () => {});
  const a = pushSubscription("https://a.example/push");
  const b = pushSubscription("https://b.example/push");
  delayed.arm();
  const subA = notifier.subscribe(a);
  const subB = notifier.subscribe(b);
  await delayed.started();
  delayed.release();
  await Promise.all([subA, subB]);
  assert.equal(notifier.has(a.endpoint), true);
  assert.equal(notifier.has(b.endpoint), true);
  assert.deepEqual((await inner.get<any[]>("push"))?.map((s) => s.endpoint).sort(), [a.endpoint, b.endpoint]);

  // A later unsubscribe queued behind an overlapping subscribe must not be lost either.
  const innerQueued = memoryStorage();
  const queuedDelay = delayedWrites(innerQueued, "push");
  const queued = new Notifier(queuedDelay.storage, (id) => id, () => {});
  queuedDelay.arm();
  const queuedA = queued.subscribe(a);
  const queuedB = queued.subscribe(b);
  const removedA = queued.unsubscribe(a.endpoint);
  await queuedDelay.started();
  queuedDelay.release();
  await Promise.all([queuedA, queuedB, removedA]);
  assert.equal(queued.has(a.endpoint), false);
  assert.equal(queued.has(b.endpoint), true);
  assert.deepEqual((await innerQueued.get<any[]>("push"))?.map((s) => s.endpoint), [b.endpoint]);

  const innerCommitted = memoryStorage();
  const storage = committedFaulty(innerCommitted, (key) => key === "push");
  const warnings: string[] = [];
  const c = pushSubscription("https://c.example/push");
  const committed = new Notifier(storage, (id) => id, (msg) => warnings.push(msg));
  await committed.subscribe(c);
  assert.equal(committed.has(c.endpoint), true);
  assert.deepEqual((await innerCommitted.get<any[]>("push"))?.map((s) => s.endpoint), [c.endpoint]);
  await committed.unsubscribe(c.endpoint);
  assert.equal(committed.has(c.endpoint), false);
  assert.deepEqual(await innerCommitted.get("push"), []);
  assert.ok(warnings.filter((warning) => /committed/.test(warning)).length >= 2);
});

test("Notifier send gone-cleanup serializes with subscribes and handles committed errors", async () => {
  const inner = memoryStorage();
  const delayed = delayedWrites(inner, "push");
  const notifier = new Notifier(delayed.storage, (id) => id, () => {});
  await notifier.reload();
  const gone = pushSubscription("https://gone.example/push");
  const ok = pushSubscription("https://ok.example/push");
  await inner.set("push", [{ ...gone, createdAt: "2026-01-01T00:00:00Z" }, { ...ok, createdAt: "2026-01-01T00:00:00Z" }]);
  await notifier.reload();
  const restoreHttp = stubPushResponses({ "gone.example": 410, "ok.example": 201 });
  try {
    delayed.arm();
    const sending = notifier.send({ title: "t", body: "b", url: "./#/", tag: "x" });
    await delayed.started();
    const added = pushSubscription("https://added.example/push");
    const subscribing = notifier.subscribe(added);
    delayed.release();
    assert.equal(await sending, 1);
    await subscribing;
    assert.equal(notifier.has(gone.endpoint), false);
    assert.equal(notifier.has(ok.endpoint), true);
    assert.equal(notifier.has(added.endpoint), true);
    assert.deepEqual((await inner.get<any[]>("push"))?.map((s) => s.endpoint).sort(), [added.endpoint, ok.endpoint]);
  } finally {
    restoreHttp();
  }

  const innerCommitted = memoryStorage();
  const committedStorage = committedFaulty(innerCommitted, (key) => key === "push");
  const warnings: string[] = [];
  const committedNotifier = new Notifier(committedStorage, (id) => id, (msg) => warnings.push(msg));
  await committedNotifier.reload();
  await innerCommitted.set("push", [{ ...gone, createdAt: "2026-01-01T00:00:00Z" }, { ...ok, createdAt: "2026-01-01T00:00:00Z" }]);
  await committedNotifier.reload();
  const restoreHttp2 = stubPushResponses({ "gone.example": 410, "ok.example": 201 });
  try {
    assert.equal(await committedNotifier.send({ title: "t", body: "b", url: "./#/", tag: "x" }), 1);
  } finally {
    restoreHttp2();
  }
  assert.equal(committedNotifier.has(gone.endpoint), false);
  assert.equal(committedNotifier.has(ok.endpoint), true);
  assert.deepEqual((await innerCommitted.get<any[]>("push"))?.map((s) => s.endpoint), [ok.endpoint]);
  assert.ok(warnings.some((warning) => /committed/.test(warning)));
});

test("HostManager add/update/remove keep live connections in step with committed host writes", async () => {
  const inner = memoryStorage();
  const storage = committedFaulty(inner);
  const gate = new RestoreGate();
  const warnings: string[] = [];
  const store = new HostStore(storage, gate, (msg) => warnings.push(msg));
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
  const removed: string[] = [];
  manager.on("host_rm", ({ hostId }) => removed.push(hostId));

  const added = await manager.add({ label: "one", connection: "tcp://one:1" });
  assert.equal(manager.hosts().length, 1);
  assert.equal(manager.hosts()[0].label, "one");
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((h) => h.id), [added.id]);
  assert.deepEqual(spawned, [added.id]);

  const updated = await manager.update(added.id, { label: "two", connection: "tcp://two:1" });
  assert.equal(updated.label, "two");
  assert.equal((await inner.get<SavedHost[]>("hosts"))?.[0].connection, "tcp://two:1");
  assert.equal((manager.hosts()[0] as any).connection, "tcp://two:1");
  assert.ok(stopped.includes(added.id), "connection patch reconnects the live connection");
  assert.equal(spawned.length, 2);

  await manager.remove(added.id);
  assert.equal(manager.hosts().length, 0);
  assert.deepEqual((await inner.get<SavedHost[]>("hosts")) ?? [], []);
  assert.deepEqual(removed, [added.id]);
  assert.ok(warnings.filter((warning) => /committed/.test(warning)).length >= 3);
});

test("RecordStore mutators complete and notify on committed writes while non-committed failures still reject", async (t) => {
  const inner = memoryStorage();
  const storage = committedFaulty(inner);
  const warnings: string[] = [];
  const changed: string[] = [];
  const records = new RecordStore(
    storage,
    (kind) => changed.push(kind),
    new RestoreGate(),
    (msg) => warnings.push(msg),
  );
  await records.load();
  const note = await records.addNote({ body: "first" });
  await records.updateNote(note.id, { body: "edited" });
  const idea = await records.addIdea({ title: "idea" });
  await records.addComment(idea.id, "comment");
  const wiki = await records.addWiki({ title: "Page", content: "v1" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  await records.updateWiki(wiki.id, { content: "v2" });
  await records.restoreWiki(wiki.id, records.wikiHistory(wiki.id)[0].at);
  await records.remove("notes", note.id);
  const imported = await records.import({ notes: [{ id: "imported", body: "from file" }] });
  assert.deepEqual(imported, { notes: 1, ideas: 0, wiki: 0 });
  assert.ok(changed.includes("notes"));
  assert.ok(changed.includes("ideas"));
  assert.ok(changed.includes("wiki"));
  assert.equal((await inner.get<any[]>("records-notes"))?.[0].id, "imported");
  const storedIdeas = await inner.get<any[]>("records-ideas");
  assert.equal(storedIdeas?.[0].id, idea.id);
  const storedWiki = await inner.get<any[]>("records-wiki");
  assert.equal(storedWiki?.[0].id, wiki.id);
  assert.equal(storedWiki?.[0].content, "v1");
  assert.ok(warnings.filter((warning) => /committed/.test(warning)).length >= 8);

  const failingInner = memoryStorage();
  let notifications = 0;
  const failing = new RecordStore(faultyStorage(failingInner, { set: (key) => key === "records-notes" }), () => notifications++);
  await failing.load();
  await assert.rejects(failing.addNote({ body: "nope" }), /injected set failure/);
  assert.equal(notifications, 0);
});

test("BoardStore mutators complete on committed writes", async () => {
  const inner = memoryStorage();
  const warnings: string[] = [];
  const boards = new BoardStore(committedFaulty(inner), new RestoreGate(), (msg) => warnings.push(msg));
  await boards.load();
  const group = await boards.addGroup("G");
  await boards.updateGroup(group.id, { name: "G2" });
  await boards.assign({ kind: "agent", hostId: "h1", id: "a1" }, group.id);
  await boards.setOrder(group.id, ["h1:a1"]);
  await boards.setNote("h1", "a1", "memo");
  await boards.setFavorite("h1", "a1", true);
  await boards.orderFavorites(["h1:a1"]);
  await boards.setController("h1:a1");
  await boards.reorder([group.id]);
  assert.equal(boards.get().notes["h1:a1"], "memo");
  assert.equal(boards.get().controller, "h1:a1");
  assert.equal((await inner.get<any>("boards")).notes["h1:a1"], "memo");
  await boards.removeController("h1:a1");
  await boards.forgetHost("h1");
  await boards.removeGroup(group.id);
  assert.deepEqual(boards.get().groups, []);
  assert.deepEqual((await inner.get<any>("boards")).groups, []);
  assert.ok(warnings.filter((warning) => /committed/.test(warning)).length >= 12);
});

test("Automation.set and usage-sent persistence continue on committed writes and notify", async () => {
  const inner = memoryStorage();
  const logs: string[] = [];
  let changes = 0;
  const pushes: unknown[] = [];
  const automation = new Automation(
    committedFaulty(inner),
    {} as any,
    {
      usage: async () => [{ label: "A", providers: [{ providerId: "claude", displayName: "Claude", windows: [{ label: "Session", usedPct: 95, resetsAt: "2026-12-18T10:00:00Z" }] }] }],
      push: async (payload) => void pushes.push(payload),
      onChange: () => changes++,
      log: (msg) => logs.push(msg),
    },
    new RestoreGate(),
  );
  await automation.load();
  const next = await automation.set({ timeZone: "UTC" });
  assert.equal(next.timeZone, "UTC");
  assert.equal((await inner.get<any>("automation")).timeZone, "UTC");
  assert.equal(changes, 1);
  assert.equal((await automation.checkUsage()).length, 1);
  assert.equal(pushes.length, 1);
  assert.equal((await inner.get<any>("automation-sent"))["claude|Claude|Session"], "2026-12-18T10");
  assert.ok(logs.filter((line) => /committed/.test(line)).length >= 2);
});

test("ThumbStore put/putFiles and eviction complete on committed writes", async () => {
  const inner = memoryStorage();
  const warnings: string[] = [];
  const thumbs = new ThumbStore(committedFaulty(inner), 1, new RestoreGate(), (msg) => warnings.push(msg));
  await thumbs.load();
  await thumbs.put("m1", ["data:image/png;base64,AAA"]);
  await thumbs.putFiles("m1", [{ fileName: "a.txt", size: 1, mimeType: "text/plain" }]);
  assert.deepEqual(await thumbs.get(["m1"]), { m1: ["data:image/png;base64,AAA"] });
  assert.deepEqual(await thumbs.getFiles(["m1"]), { m1: [{ fileName: "a.txt", size: 1, mimeType: "text/plain" }] });
  await thumbs.put("m2", ["data:image/png;base64,BBB"]);
  assert.deepEqual(await thumbs.get(["m1", "m2"]), { m2: ["data:image/png;base64,BBB"] });
  assert.deepEqual(await inner.get<string[]>("thumbs-index"), ["m2"]);
  assert.equal(await inner.get("thumb-m1"), null);
  assert.equal(await inner.get("files-m1"), null);
  assert.ok(warnings.filter((warning) => /committed/.test(warning)).length >= 6);
});

test("AutoApprover.saveLog treats a committed log write as saved without a failure warning", async () => {
  const inner = memoryStorage();
  const rule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-17T00:00:00Z" };
  await inner.set("autoApprove", [rule]);
  const warnings: string[] = [];
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const approved: Array<{ agentId: string; requestId: string }> = [];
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
        ref: (agentId: string) => ({
          respondToPermission: async (body: { requestId: string }) => {
            approved.push({ agentId, requestId: body.requestId });
          },
        }),
      },
    }),
  };
  const boards = { get: () => ({ groups: [], assign: {} }) } as any;
  const app = new AutoApprover(committedFaulty(inner, (key) => key === "autoApproveLog"), manager as any, boards, (msg) => warnings.push(msg), {
    gate: new RestoreGate(),
  });
  agents.push({
    id: "a1",
    hostId: "h1",
    title: "Agent",
    status: "idle",
    pendingPermissions: [{ id: "p1", kind: "tool", name: "Read", input: { file_path: "/tmp/a" } }],
    archivedAt: null,
  } as unknown as AgentView);
  await app.start();
  await tick();
  assert.deepEqual(approved, [{ agentId: "a1", requestId: "p1" }]);
  const stored = await inner.get<Array<{ summary: string }>>("autoApproveLog");
  assert.deepEqual(stored?.map((entry) => entry.summary), ["/tmp/a"]);
  assert.deepEqual(app.list().log.map((entry) => entry.summary), ["/tmp/a"]);
  assert.ok(warnings.some((warning) => /committed/.test(warning)));
  assert.ok(!warnings.some((warning) => /log could not be saved/.test(warning)));
});

test("PUT /api/scratch succeeds when the write committed before a directory sync failure", async () => {
  const inner = memoryStorage();
  const target = committedFaulty(inner, (key) => key === "scratch");
  const app = Fastify();
  await boardsRoutes(app, {
    manager: {} as any,
    boards: {} as any,
    storage: target,
    controller: {} as any,
    publishBoards: () => {},
    gate: new RestoreGate(),
  } as any);
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => void warnings.push(args.map(String).join(" "));
  try {
    const response = await app.inject({ method: "PUT", url: "/api/scratch", payload: { text: "memo" } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().text, "memo");
  } finally {
    console.warn = originalWarn;
    await app.close();
  }
  assert.equal((await inner.get<any>("scratch"))?.text, "memo");
  assert.ok(warnings.some((warning) => /committed/.test(warning)));
});

test("FileStorage.delete marks a post-rm directory sync failure as committed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-delete-committed-"));
  const originalOpen = fsPromises.open;
  let failing = false;
  fsPromises.open = (async (file: any, flags: any, mode: any) => {
    if (failing && String(file) === dir && flags === "r") throw Object.assign(new Error("injected directory sync failure"), { code: "EIO" });
    return originalOpen(file, flags, mode);
  }) as typeof fsPromises.open;
  try {
    const storage = await openStorage({ databaseUrl: null, oracle: null, dataDir: dir, encryptionKey: null, log: () => {} });
    await storage.set("hosts", [{ id: "h1" }]);
    failing = true;
    let error: any;
    await storage.delete("hosts").catch((caught) => (error = caught));
    failing = false;
    assert.equal(error?.committed, true);
    assert.match(error.message, /committed.*delete|delete committed/i);
    assert.equal(await storage.get("hosts"), undefined, "the key was removed before the sync failure");
    await storage.close();
  } finally {
    fsPromises.open = originalOpen;
    await rm(dir, { recursive: true, force: true });
  }
});
