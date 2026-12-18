import { test } from "node:test";
import assert from "node:assert/strict";
import { Automation } from "../server/automation.ts";
import { BoardStore } from "../server/boards.ts";
import { HostManager } from "../server/hostManager.ts";
import { RecordStore } from "../server/records.ts";
import { RestoreGate } from "../server/restoreGate.ts";
import { HostStore, type SavedHost } from "../server/store.ts";
import { ThumbStore } from "../server/thumbs.ts";
import type { Storage } from "../server/storage.ts";
import { faultyStorage } from "./faultStorage.ts";
import { memoryStorage } from "./helpers.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

function flakyStorage() {
  const inner = memoryStorage();
  let failKey: string | null = null;
  const storage = faultyStorage(inner, {
    set: (key) => (failKey !== null && key === failKey ? new Error(`ENOSPC ${key}`) : false),
  });
  return {
    inner,
    storage,
    fail(key: string | null) {
      failKey = key;
    },
  };
}

test("RecordStore rolls back non-committed failures and does not persist them on the next write", async (t) => {
  const { inner, storage, fail } = flakyStorage();
  const records = new RecordStore(storage);
  await records.load();
  const first = await records.addNote({ body: "first" });
  const idea = await records.addIdea({ title: "idea" });

  fail("records-notes");
  await assert.rejects(records.addNote({ body: "failed note" }), /ENOSPC/);
  await assert.rejects(records.updateNote(first.id, { body: "failed edit" }), /ENOSPC/);
  await assert.rejects(records.remove("notes", first.id), /ENOSPC/);
  await assert.rejects(records.import({ notes: [{ id: "failed-import", body: "x" }] }), /ENOSPC/);
  assert.deepEqual(records.list("notes").map((n) => n.body), ["first"]);
  assert.deepEqual((await inner.get<any[]>("records-notes"))?.map((n) => n.body), ["first"]);

  fail("records-ideas");
  await assert.rejects(records.updateIdea(idea.id, { title: "failed idea" }), /ENOSPC/);
  await assert.rejects(records.addComment(idea.id, "failed comment"), /ENOSPC/);
  assert.equal(records.list("ideas")[0].title, "idea");
  assert.deepEqual(records.list("ideas")[0].comments, []);
  assert.deepEqual((await inner.get<any[]>("records-ideas"))?.map((i) => i.title), ["idea"]);

  fail("records-wiki");
  await assert.rejects(records.addWiki({ title: "Failed", content: "x" }), /ENOSPC/);
  assert.deepEqual(records.list("wiki"), []);
  assert.equal(await inner.get("records-wiki"), undefined);

  fail(null);
  await records.addNote({ body: "second" });
  const stored = await inner.get<any[]>("records-notes");
  assert.deepEqual(stored?.map((n) => n.body), ["second", "first"]);
  assert.ok(!stored?.some((n) => n.body === "failed note" || n.body === "x"));

  // A timed wiki update whose history write fails non-committed rolls the document back too;
  // the next update retries and persists the history snapshot.
  const wikiStore = new RecordStore(storage);
  await wikiStore.load();
  const wiki = await wikiStore.addWiki({ title: "Page", content: "v1" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  fail("records-wiki-history");
  await assert.rejects(wikiStore.updateWiki(wiki.id, { content: "v2" }), /ENOSPC/);
  assert.equal(wikiStore.list("wiki")[0].content, "v1");
  assert.deepEqual(wikiStore.wikiHistory(wiki.id), []);
  assert.equal((await inner.get<any[]>("records-wiki"))?.[0].content, "v1");
  assert.equal(await inner.get("records-wiki-history"), undefined);
  fail(null);
  await wikiStore.updateWiki(wiki.id, { content: "v3" });
  assert.equal(wikiStore.list("wiki")[0].content, "v3");
  assert.deepEqual(wikiStore.wikiHistory(wiki.id).map((v) => v.content), ["v1"]);
  assert.equal((await inner.get<any[]>("records-wiki"))?.[0].content, "v3");
  assert.deepEqual((await inner.get<any>("records-wiki-history"))[wiki.id]?.map((v: any) => v.content), ["v1"]);
});

test("BoardStore rolls back every non-committed mutation so later saves do not persist it", async () => {
  const { inner, storage, fail } = flakyStorage();
  const boards = new BoardStore(storage);
  await boards.load();
  const group = await boards.addGroup("Group");
  await boards.setNote("h1", "a1", "kept");

  fail("boards");
  await assert.rejects(boards.addGroup("Failed"));
  await assert.rejects(boards.updateGroup(group.id, { name: "Failed" }));
  await assert.rejects(boards.removeGroup(group.id));
  await assert.rejects(boards.assign({ kind: "agent", hostId: "h1", id: "a1" }, group.id));
  await assert.rejects(boards.setNote("h1", "a1", "failed memo"));
  await assert.rejects(boards.setFavorite("h1", "a1", true));
  await assert.rejects(boards.forgetHost("h1"));
  assert.deepEqual(boards.get().groups.map((g) => g.name), ["Group"]);
  assert.equal(boards.get().notes["h1:a1"], "kept");
  assert.deepEqual(boards.get().favorites, []);
  assert.deepEqual((await inner.get<any>("boards")).groups.map((g: any) => g.name), ["Group"]);
  assert.equal((await inner.get<any>("boards")).notes["h1:a1"], "kept");

  fail(null);
  const second = await boards.addGroup("Second");
  const stored = await inner.get<any>("boards");
  assert.deepEqual(stored.groups.map((g: any) => g.name), ["Group", "Second"]);
  assert.ok(stored.groups.some((g: any) => g.id === second.id));
  assert.equal(stored.notes["h1:a1"], "kept");
});

test("HostStore and HostManager keep live connections and storage in step on non-committed failures", async () => {
  const { inner, storage, fail } = flakyStorage();
  const gate = new RestoreGate();
  const warnings: string[] = [];
  const store = new HostStore(storage, gate, (msg) => warnings.push(msg));
  const manager = new HostManager(store, gate);
  const spawned: string[] = [];
  const stopped: string[] = [];
  const removed: string[] = [];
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
  manager.on("host_rm", ({ hostId }) => removed.push(hostId));

  const added = await manager.add({ label: "one", connection: "tcp://one:1" });

  fail("hosts");
  await assert.rejects(manager.add({ label: "failed", connection: "tcp://failed:1" }), /ENOSPC/);
  await assert.rejects(manager.update(added.id, { label: "failed" }), /ENOSPC/);
  await assert.rejects(manager.remove(added.id), /ENOSPC/);
  assert.equal(manager.hosts().length, 1);
  assert.equal(manager.hosts()[0].label, "one");
  assert.equal(store.get(added.id)?.label, "one");
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((h) => h.id), [added.id]);
  assert.deepEqual(spawned, [added.id], "failed add did not spawn a connection");
  assert.deepEqual(stopped, [], "failed remove did not stop the live connection");
  assert.deepEqual(removed, [], "failed remove did not emit host_rm");
  assert.ok((manager as any).connections.has(added.id));

  fail(null);
  await manager.update(added.id, { label: "two" });
  assert.equal((await inner.get<SavedHost[]>("hosts"))?.[0].label, "two");
  await manager.remove(added.id);
  assert.deepEqual(await inner.get("hosts"), []);
  assert.equal(manager.hosts().length, 0);
  assert.deepEqual(stopped, [added.id]);
  assert.deepEqual(removed, [added.id]);
});

test("Automation rolls back non-committed config and sent-state mutations", async () => {
  const { inner, storage, fail } = flakyStorage();
  let changes = 0;
  const pushes: unknown[] = [];
  let usageData = [
    {
      label: "H",
      providers: [
        { providerId: "claude", displayName: "Claude", windows: [{ label: "Session", usedPct: 95, resetsAt: "2026-12-18T10:30:00.000Z" }] },
      ],
    },
  ];
  const sent: string[] = [];
  const automation = new Automation(
    storage,
    { connection: () => ({ send: async (agent: string, text: string) => void sent.push(`${agent}:${text}`) }) } as any,
    {
      usage: async () => usageData,
      push: async (payload) => void pushes.push(payload),
      onChange: () => changes++,
      log: () => {},
    },
    new RestoreGate(),
  );
  await automation.load();
  await automation.set({ timeZone: "Asia/Seoul" });
  assert.equal(changes, 1);

  fail("automation");
  await assert.rejects(automation.set({ timeZone: "UTC" }), /ENOSPC/);
  await assert.rejects(automation.set({ schedules: [{ id: "s1", enabled: true, agent: "h1:a1", text: "hi", time: "09:00", days: [], mode: "queue" }] }), /ENOSPC/);
  assert.equal(automation.get().timeZone, "Asia/Seoul");
  assert.deepEqual(automation.get().schedules, []);
  assert.equal((await inner.get<any>("automation")).timeZone, "Asia/Seoul");
  assert.equal(changes, 1, "failed writes do not notify listeners");

  fail("automation-sent");
  await assert.rejects(automation.checkUsage(), /ENOSPC/);
  assert.equal(pushes.length, 0, "no alert is pushed before its sent state persists");
  assert.equal(await inner.get("automation-sent"), undefined);
  fail(null);
  assert.equal((await automation.checkUsage()).length, 1, "the failed window is retried, not suppressed in memory");
  assert.equal(pushes.length, 1);
  assert.equal((await inner.get<any>("automation-sent"))["claude|Claude|Session"], "2026-12-18T10");

  fail(null);
  await automation.set({ schedules: [{ id: "s1", enabled: true, agent: "h1:a1", text: "hi", time: "09:00", days: [], mode: "queue", once: "2026-12-08" }] });
  await automation.set({ timeZone: "UTC" });
  fail("automation");
  await assert.rejects(automation.runSchedules(new Date("2026-12-08T09:00:20Z")), /ENOSPC/);
  assert.equal(automation.get().schedules[0].lastRun, undefined, "failed schedule save leaves memory untouched");
  fail(null);
  assert.equal(await automation.runSchedules(new Date("2026-12-08T09:00:30Z")), 1);
  assert.equal(automation.get().schedules[0].enabled, false);
  await tick();
});

test("BoardStore serializes concurrent mutations so a failed write cannot clobber a successful one", async () => {
  const inner = memoryStorage();
  let boardSets = 0;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const firstRelease = new Promise<void>((resolve) => (release = resolve));
  const storage: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key !== "boards") return inner.set(key, value);
      boardSets += 1;
      if (boardSets === 1) {
        started();
        await firstRelease;
        throw new Error("ENOSPC boards");
      }
      await inner.set(key, value);
    },
  };
  const boards = new BoardStore(storage);
  await boards.load();
  const first = boards.addGroup("A");
  await firstStarted;
  const second = boards.addGroup("B");
  await tick();
  assert.equal(boardSets, 1, "the second mutation waits for the first write to settle");
  release();
  await assert.rejects(first, /ENOSPC/);
  const saved = await second;
  assert.deepEqual(boards.get().groups.map((group) => group.name), ["B"]);
  assert.deepEqual((await inner.get<any>("boards")).groups.map((group: any) => group.name), ["B"]);
  await boards.addGroup("C");
  const stored = await inner.get<any>("boards");
  assert.deepEqual(stored.groups.map((group: any) => group.name), ["B", "C"]);
  assert.ok(stored.groups.some((group: any) => group.id === saved.id));
});

test("HostStore serializes concurrent mutations and a failed update does not leak into connection.saved", async () => {
  const inner = memoryStorage();
  let hostSets = 0;
  let started!: () => void;
  const firstStarted = new Promise<void>((resolve) => (started = resolve));
  let release!: () => void;
  const firstRelease = new Promise<void>((resolve) => (release = resolve));
  const storage: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key !== "hosts") return inner.set(key, value);
      hostSets += 1;
      if (hostSets === 1) {
        started();
        await firstRelease;
        throw new Error("ENOSPC hosts");
      }
      await inner.set(key, value);
    },
  };
  const store = new HostStore(storage);
  const first = store.add({ label: "A", connection: "tcp://a:1" });
  await firstStarted;
  const second = store.add({ label: "B", connection: "tcp://b:1" });
  await tick();
  assert.equal(hostSets, 1, "the second mutation waits for the first write to settle");
  release();
  await assert.rejects(first, /ENOSPC/);
  const saved = await second;
  assert.deepEqual(store.list().map((item) => item.id), [saved.id]);
  assert.deepEqual((await inner.get<SavedHost[]>("hosts"))?.map((item) => item.id), [saved.id]);

  // A failed PATCH replaces neither the stored list nor the live connection's saved reference.
  const { inner: liveInner, storage: liveStorage, fail } = flakyStorage();
  const gate = new RestoreGate();
  const liveStore = new HostStore(liveStorage, gate);
  const manager = new HostManager(liveStore, gate);
  (manager as any).verify = async () => ({ hostname: "verified" });
  (manager as any).spawn = function (this: any, host: SavedHost) {
    const connection: any = {
      saved: host,
      agents: new Map(),
      workspaces: new Map(),
      view: () => ({ id: connection.saved.id, label: connection.saved.label, connection: connection.saved.connection, status: "online" }),
      start() {},
      stop: async () => {},
    };
    this.connections.set(host.id, connection);
  };
  const added = await manager.add({ label: "one", connection: "tcp://one:1" });
  const liveSaved = (manager as any).connections.get(added.id).saved;
  fail("hosts");
  await assert.rejects(manager.update(added.id, { label: "failed", connection: "tcp://two:2", enabled: false }), /ENOSPC/);
  assert.equal(liveSaved.label, "one");
  assert.equal(liveSaved.connection, "tcp://one:1");
  assert.equal(liveSaved.enabled, true);
  assert.equal((manager as any).connections.get(added.id).saved, liveSaved);
  assert.equal(manager.hosts()[0].label, "one");
  assert.equal(liveStore.get(added.id)?.label, "one");
  assert.equal((await liveInner.get<SavedHost[]>("hosts"))?.[0].label, "one");
  fail(null);
  await manager.update(added.id, { label: "two" });
  const updatedSaved = (manager as any).connections.get(added.id).saved;
  assert.equal(updatedSaved.label, "two");
  assert.equal(liveSaved.label, "one", "the older published object stays unchanged");
  fail("hosts");
  await assert.rejects(manager.update(added.id, { label: "failed again" }), /ENOSPC/);
  assert.equal(updatedSaved.label, "two");
  assert.equal(manager.hosts()[0].label, "two");
});

test("ThumbStore keeps its in-memory index unchanged when a non-committed index write fails", async () => {
  const { inner, storage, fail } = flakyStorage();
  const thumbs = new ThumbStore(storage, 1);
  await thumbs.load();
  await thumbs.put("m1", ["data:image/png;base64,AAA"]);

  fail("thumbs-index");
  await assert.rejects(thumbs.put("m2", ["data:image/png;base64,BBB"]), /ENOSPC/);
  assert.deepEqual(await inner.get<string[]>("thumbs-index"), ["m1"]);
  assert.deepEqual(await thumbs.get(["m1", "m2"]), { m1: ["data:image/png;base64,AAA"] });

  fail("thumb-m3");
  await assert.rejects(thumbs.put("m3", ["data:image/png;base64,CCC"]), /ENOSPC/);
  assert.deepEqual(await inner.get<string[]>("thumbs-index"), ["m1"]);

  fail(null);
  await thumbs.put("m4", ["data:image/png;base64,DDD"]);
  assert.deepEqual(await inner.get<string[]>("thumbs-index"), ["m4"]);
  assert.deepEqual(await thumbs.get(["m1", "m2", "m4"]), { m4: ["data:image/png;base64,DDD"] });
  assert.equal(await inner.get("thumb-m1"), null, "eviction cleans the previously indexed entry");
  assert.ok(!((await inner.get<string[]>("thumbs-index")) ?? []).includes("m2"));
});
