import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as webpush from "web-push";
import type { AgentView } from "../server/views.ts";
import { exportBackup, importBackup } from "../server/backup.ts";
import { bindHostStatePersistence, reloadAfterRestore, restoreBackup, RestoreGate, type RestoreServices } from "../server/restore.ts";
import { BoardStore } from "../server/boards.ts";
import { RecordStore } from "../server/records.ts";
import { ThumbStore } from "../server/thumbs.ts";
import { HubSettingsStore } from "../server/settings.ts";
import { Notifier } from "../server/notify.ts";
import { AutoApprover } from "../server/autoapprove.ts";
import { Automation } from "../server/automation.ts";
import { FavoritesController } from "../server/controller.ts";
import { HeldStore, TurnStore } from "../server/stores.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";
import { metrics, resetMetrics } from "../server/metrics.ts";
import { reconcileHostMetrics, trackHostMetrics } from "../server/hostMetrics.ts";

class FakeManager extends EventEmitter {
  held = new HeldStore((items) => this.emit("held", items));
  turns = new TurnStore((items) => this.emit("turns", items));
  online = true;
  list: AgentView[] = [];
  hostViews: Array<{ id: string; status: string; health: { drops: number } }> = [];
  calls: string[] = [];
  responses: Array<{ agentId: string; requestId: string }> = [];

  agents(): AgentView[] {
    return this.online ? this.list : [];
  }
  hosts() {
    return this.hostViews;
  }
  workspaces() {
    return [];
  }
  async stop(): Promise<void> {
    this.calls.push("stop");
    this.online = false;
  }
  async reloadStore(): Promise<void> {
    this.calls.push("reloadStore");
  }
  async start(): Promise<void> {
    this.calls.push("start");
    this.online = true;
  }
  api() {
    return {
      agents: {
        ref: (agentId: string) => ({
          respondToPermission: async (body: { requestId: string }) => {
            this.responses.push({ agentId, requestId: body.requestId });
          },
        }),
      },
    };
  }
}

const flush = () => new Promise((r) => setTimeout(r, 10));
const tick = () => new Promise((r) => setImmediate(r));
const agent = (permissions: unknown[]): AgentView =>
  ({ id: "a1", hostId: "h1", title: "Agent", status: "idle", pendingPermissions: permissions, archivedAt: null }) as unknown as AgentView;

function createServices(target: Storage, gate: RestoreGate) {
  const manager = new FakeManager();
  const boards = new BoardStore(target, gate);
  const records = new RecordStore(target, (kind) => manager.emit("records", { kind }), gate);
  const thumbs = new ThumbStore(target, 300, gate);
  const notifier = new Notifier(target, (id) => id, () => {}, gate);
  const settings = new HubSettingsStore(target, (value) => notifier.setFilter((kind) => value.notify[kind]), gate);
  const warnings: string[] = [];
  const autoApprover = new AutoApprover(target, manager as any, boards, (msg) => warnings.push(msg), { gate });
  const automation = new Automation(
    target,
    manager as any,
    {
      usage: async () => [],
      push: async () => {},
      onChange: () => manager.emit("automation", automation.get()),
      log: () => {},
    },
    gate,
  );
  const controller = new FavoritesController(manager as any, boards, () => manager.emit("controller", controller.state()), target, records, gate);
  const publishBoards = () => manager.emit("boards", boards.get());
  const services: RestoreServices = {
    storage: target,
    manager: manager as any,
    boards,
    records,
    thumbs,
    settings,
    notifier,
    autoApprover,
    automation,
    controller,
    publishBoards,
    gate,
  };
  return { services, manager, boards, records, thumbs, notifier, settings, warnings, autoApprover, automation, controller, publishBoards };
}

async function loadServices(services: RestoreServices): Promise<void> {
  await services.boards.load();
  await services.records.load();
  await services.thumbs.load();
  services.manager.held.load(await services.storage.get("held"));
  services.manager.turns.load(await services.storage.get("turns"));
  await services.settings.load();
  await services.notifier.start(services.manager);
  await services.autoApprover.start();
  await services.automation.load();
  await services.controller.load();
}

const backupWith = (data: Record<string, unknown>) => ({
  format: "paseo-agent-hub-backup",
  version: 1,
  createdAt: "2026-12-18T00:00:00.000Z",
  data,
});

test("HTTP restore reloads every backed-up stateful service so restored state is live and not overwritten", async () => {
  const manager = new FakeManager();
  const target = memoryStorage();
  const oldVapid = webpush.generateVAPIDKeys();
  const oldPush = { endpoint: "https://old.example/push", keys: { p256dh: "old", auth: "old" }, createdAt: "2026-12-17T00:00:00.000Z" };
  await target.set("vapid", oldVapid);
  await target.set("push", [oldPush]);
  await target.set("settings", { notify: { permission: true, finished: true, error: true, updates: true } });
  await target.set("boards", { groups: [{ id: "oldg", name: "old", color: "blue" }], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] });
  await target.set("records-notes", [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" }]);
  await target.set("autoApprove", [{ id: "old-rule", enabled: true, scope: { type: "all" }, tool: "Write", createdAt: "2026-12-17T00:00:00.000Z" }]);
  await target.set("autoApproveLog", [{ at: "2026-12-17T00:00:00.000Z", ruleId: "old-rule", hostId: "h1", agentId: "a1", agentTitle: null, tool: "Write", summary: "old" }]);
  await target.set("automation", {
    usageAlert: { enabled: true, threshold: 90 },
    schedules: [{ id: "old-schedule", enabled: false, agent: "h1:a1", text: "old", time: "10:00", days: [], mode: "queue" }],
    snippets: [],
    timeZone: "UTC",
  });
  await target.set("automation-sent", { "old|key": "old-window" });
  await target.set("favoritesConfig", { notify: true, rules: [], scopes: {}, routes: [] });
  await target.set("controllerState", {
    pending: [{ id: "p-old", op: { op: "stop", agent: 1 }, summary: "old", at: "2026-12-17T00:00:00.000Z", from: "h1:a1" }],
    log: [{ at: "2026-12-17T00:00:00.000Z", summary: "old", result: "old", from: "h1:a1" }],
  });
  await target.set("held", { "h1:a1": [{ id: "old-held", text: "old", at: "2026-12-17T00:00:00.000Z" }] });
  await target.set("turns", { "h1:a1": { startedAt: "2026-12-17T00:00:00.000Z", endedAt: "2026-12-17T00:01:00.000Z" } });

  const boards = new BoardStore(target);
  const records = new RecordStore(target, (kind) => manager.emit("records", { kind }));
  const thumbs = new ThumbStore(target);
  const notifier = new Notifier(target, (id) => id, () => {});
  const settings = new HubSettingsStore(target, (value) => notifier.setFilter((kind) => value.notify[kind]));
  const warnings: string[] = [];
  const autoApprover = new AutoApprover(target, manager as any, boards, (msg) => warnings.push(msg));
  let automationChanged = 0;
  let controllerChanged = 0;
  let published = 0;
  let usageHosts: Array<{ label: string; providers: any[] }> = [];
  const pushes: any[] = [];
  const automation = new Automation(target, manager as any, {
    usage: async () => usageHosts,
    push: async (payload) => pushes.push(payload),
    onChange: () => {
      automationChanged += 1;
      manager.emit("automation", automation.get());
    },
    log: () => {},
  });
  const controller = new FavoritesController(
    manager as any,
    boards,
    () => {
      controllerChanged += 1;
      manager.emit("controller", controller.state());
    },
    target,
    records,
  );

  await boards.load();
  await records.load();
  await thumbs.load();
  manager.held.load(await target.get("held"));
  manager.turns.load(await target.get("turns"));
  await settings.load();
  await notifier.start(manager as any);
  await autoApprover.start();
  await automation.load();
  await controller.load();

  assert.equal(boards.get().groups[0].id, "oldg");
  assert.equal(records.list("notes")[0].id, "old-note");
  assert.equal(settings.get().notify.permission, true);
  assert.equal(notifier.allows("permission"), true);
  assert.equal(notifier.publicKey, oldVapid.publicKey);
  assert.equal(autoApprover.list().rules[0].id, "old-rule");
  assert.equal(automation.get().timeZone, "UTC");
  assert.equal(controller.state().pending[0].id, "p-old");
  assert.equal(manager.held.list("h1", "a1")[0].id, "old-held");
  assert.equal(manager.turns.get("h1", "a1")?.endedAt, "2026-12-17T00:01:00.000Z");

  // Export a backup with different restored state (including a legacy policy-invalid rule).
  const source = memoryStorage();
  const newVapid = webpush.generateVAPIDKeys();
  const newPush = { endpoint: "https://new.example/push", keys: { p256dh: "new", auth: "new" }, createdAt: "2026-12-18T00:00:00.000Z" };
  const restoredLog = { at: "2026-12-18T00:00:00.000Z", ruleId: "restored-rule", hostId: "h1", agentId: "a1", agentTitle: null, tool: "Read", summary: "restored-log" };
  await source.set("vapid", newVapid);
  await source.set("push", [newPush]);
  await source.set("settings", { notify: { permission: false, finished: true, error: false, updates: false } });
  await source.set("boards", { groups: [{ id: "newg", name: "new", color: "green" }], assign: { "h1:a:a1": "newg" }, notes: { "h1:a1": "new memo" }, order: {}, favorites: ["h1:a1"], controller: "h1:a1", controllers: ["h1:a1"] });
  await source.set("records-notes", [{ id: "new-note", title: "New", body: "new", pinned: true, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" }]);
  await source.set("autoApprove", [
    { id: "restored-rule", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-18T00:00:00.000Z" },
    { id: "legacy-invalid", enabled: true, scope: { type: "all" }, tool: "Bash", commandPrefix: "grep -E \"^foo\"", createdAt: "2026-12-18T00:00:00.000Z" },
  ]);
  await source.set("autoApproveLog", [restoredLog]);
  await source.set("automation", {
    usageAlert: { enabled: true, threshold: 80 },
    schedules: [{ id: "new-schedule", enabled: true, agent: "h1:a1", text: "new", time: "09:00", days: [], mode: "queue" }],
    snippets: [{ id: "new-snippet", title: "New", text: "new" }],
    timeZone: "Asia/Seoul",
  });
  await source.set("automation-sent", { "claude|Claude|Session": "2026-12-18T10" });
  await source.set("favoritesConfig", {
    notify: false,
    rules: [{ id: "new-rule", op: "send", agent: "*", from: "*" }],
    scopes: { "h1:a1": { wiki: ["new-doc"] } },
    routes: [{ from: "h1:a1", to: "h1:a2", kinds: { finished: true, error: false, permission: false } }],
  });
  await source.set("controllerState", {
    pending: [{ id: "p-restored", op: { op: "stop", agent: 1 }, summary: "restored", at: "2026-12-18T00:00:00.000Z", from: "h1:a1" }],
    log: [{ at: "2026-12-18T00:00:00.000Z", summary: "restored", result: "ok", from: "h1:a1" }],
  });
  await source.set("held", { "h1:a1": [{ id: "new-held", text: "new", at: "2026-12-18T00:00:00.000Z" }] });
  await source.set("turns", { "h1:a1": { startedAt: "2026-12-18T00:00:00.000Z", endedAt: "2026-12-18T00:02:00.000Z" } });

  const backup = await exportBackup(source);
  const written = await importBackup(target, JSON.parse(JSON.stringify(backup)));
  assert.ok(written.includes("autoApprove") && written.includes("automation-sent") && written.includes("favoritesConfig"));

  reconcileHostMetrics([]);
  resetMetrics();
  trackHostMetrics({ id: "removed-host", status: "online", health: { drops: 5 } });
  manager.hostViews = [{ id: "restored-host", status: "online", health: { drops: 0 } }];
  const events: string[] = [];
  for (const event of ["boards", "records", "controller", "automation", "held", "turns"]) manager.on(event, () => events.push(event));
  const publishBoards = () => {
    published += 1;
    manager.emit("boards", boards.get());
  };
  await reloadAfterRestore({
    storage: target,
    manager: manager as any,
    boards,
    records,
    thumbs,
    settings,
    notifier,
    autoApprover,
    automation,
    controller,
    publishBoards,
  });

  assert.equal(manager.calls[0], "stop", "host connections are stopped before state reload");
  assert.equal(manager.calls.at(-1), "start", "host connections reconnect after restored services are loaded");
  const hostOnline = metrics.hostOnline.render("hub_host_online", "g").join("\n");
  assert.doesNotMatch(hostOnline, /removed-host/, "restore prunes host metric series no longer in the host list");
  assert.match(hostOnline, /hub_host_online\{host="restored-host"\} 1/);
  assert.doesNotMatch(metrics.hostDrops.render("hub_host_drops_total", "g").join("\n"), /removed-host/);
  assert.deepEqual(boards.get().groups.map((g) => g.id), ["newg"]);
  assert.deepEqual(records.list("notes").map((n) => n.id), ["new-note"]);
  assert.deepEqual(settings.get().notify, { permission: false, finished: true, error: false, updates: false });
  assert.equal(notifier.allows("permission"), false);
  assert.equal(notifier.allows("finished"), true);
  assert.equal(notifier.publicKey, newVapid.publicKey);
  assert.equal(notifier.has(newPush.endpoint), true);
  assert.equal(notifier.has(oldPush.endpoint), false);
  assert.deepEqual(autoApprover.list().rules.map((r) => r.id), ["restored-rule"]);
  assert.match(warnings.join(" "), /rule ignored/);
  assert.deepEqual(autoApprover.list().log.map((entry) => entry.summary), ["restored-log"]);
  assert.deepEqual(automation.get(), backup.data.automation);
  assert.deepEqual(controller.state().config.rules.map((r) => r.id), ["new-rule"]);
  assert.deepEqual(controller.state().pending.map((p) => p.id), ["p-restored"]);
  assert.equal(manager.held.list("h1", "a1")[0].id, "new-held");
  assert.equal(manager.turns.get("h1", "a1")?.endedAt, "2026-12-18T00:02:00.000Z");
  assert.equal(published, 1);
  assert.ok(automationChanged >= 1 && controllerChanged >= 1);
  for (const event of ["boards", "records", "controller", "automation", "held", "turns"]) assert.ok(events.includes(event), `browser event ${event}`);

  // Restored automation config and sent window are active (stale old sent/state does not overwrite).
  usageHosts = [{ label: "A", providers: [{ providerId: "claude", displayName: "Claude", windows: [{ label: "Session", usedPct: 85, resetsAt: "2026-12-18T10:30:00.000Z" }] }] }];
  assert.equal((await automation.checkUsage()).length, 0, "restored threshold and sent window suppress a duplicate alert");
  assert.equal(pushes.length, 0);
  assert.deepEqual(await target.get("automation-sent"), { "claude|Claude|Session": "2026-12-18T10" });

  // Restored auto-approve rule works and appends to the restored log instead of the pre-restore log.
  manager.list = [agent([{ id: "p-restored", kind: "tool", name: "Read", input: { file_path: "/tmp/restored" } }])];
  manager.emit("agent", manager.list[0]);
  await flush();
  assert.deepEqual(manager.responses, [{ agentId: "a1", requestId: "p-restored" }]);
  const storedLog = await target.get<Array<{ summary: string }>>("autoApproveLog");
  assert.deepEqual(storedLog?.map((entry) => entry.summary), ["restored-log", "/tmp/restored"]);

  // Restored controller pending action and config are live; stale controller log is not written back.
  assert.equal(await controller.decide("p-restored", false), "사용자가 취소함");
  const storedState = await target.get<{ pending: unknown[]; log: Array<{ summary: string }> }>("controllerState");
  assert.deepEqual(storedState?.pending, []);
  assert.deepEqual(storedState?.log.map((entry) => entry.summary), ["restored", "restored"]);
  await controller.setConfig({ notify: true });
  const storedConfig = await target.get<{ notify: boolean; rules: Array<{ id: string }> }>("favoritesConfig");
  assert.equal(storedConfig?.notify, true);
  assert.deepEqual(storedConfig?.rules.map((r) => r.id), ["new-rule"]);

  // A settings update starts from restored values and keeps the notifier filter in sync.
  await settings.update({ notify: { updates: true } });
  assert.equal(settings.get().notify.permission, false);
  assert.equal(notifier.allows("updates"), true);
  assert.deepEqual(await target.get("settings"), { notify: { permission: false, finished: true, error: false, updates: true } });
  reconcileHostMetrics([]);
  resetMetrics();
});

test("restoreBackup stops hosts before import and drains in-flight record writes before restoring", async () => {
  const inner = memoryStorage();
  await inner.set("records-notes", [{ id: "old-note", title: "Old", body: "old", pinned: false, createdAt: "2026-12-17T00:00:00.000Z", updatedAt: "2026-12-17T00:00:00.000Z" }]);
  const events: string[] = [];
  let recordSets = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));
  let releaseFirst!: () => void;
  const release = new Promise<void>((resolve) => (releaseFirst = resolve));
  const target: Storage = {
    kind: inner.kind,
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      events.push(`set-start:${key}`);
      if (key === "records-notes") {
        recordSets += 1;
        if (recordSets === 1) {
          firstStarted();
          await release;
        }
      }
      await inner.set(key, value);
      events.push(`set-done:${key}`);
    },
  };
  const gate = new RestoreGate();
  const h = createServices(target, gate);
  const originalStop = h.manager.stop.bind(h.manager);
  h.manager.stop = async () => {
    events.push("stop");
    await originalStop();
  };
  await loadServices(h.services);

  const pendingUpdate = h.records.updateNote("old-note", { body: "edit in flight" });
  await started;
  const restoring = restoreBackup(
    h.services,
    backupWith({
      hosts: [],
      "records-notes": [{ id: "new-note", title: "New", body: "new", pinned: true, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" }],
    }),
  );
  await tick();
  assert.ok(events.includes("stop"), "hosts are stopped as soon as restore begins");
  assert.equal(recordSets, 1, "the restore import waits for the in-flight write instead of racing it");

  let queuedDone = false;
  const queued = h.records.addNote({ body: "after restore" }).then((note) => {
    queuedDone = true;
    return note;
  });
  await tick();
  assert.equal(queuedDone, false, "new record writes are blocked while restore is active");

  releaseFirst();
  await pendingUpdate;
  await restoring;
  const added = await queued;
  const stopAt = events.indexOf("stop");
  const importAt = events.findIndex((event, index) => index > stopAt && event === "set-start:hosts");
  assert.ok(stopAt >= 0 && importAt > stopAt, "host connections stop before the backup import writes keys");

  const notes = h.records.list("notes");
  assert.deepEqual(notes.map((note) => note.id), [added.id, "new-note"], "restored notes are kept and the queued write applies on top of them");
  const stored = await inner.get<Array<{ id: string; body: string }>>("records-notes");
  assert.ok(stored?.some((note) => note.id === "new-note"));
  assert.ok(stored?.some((note) => note.id === added.id));
  assert.ok(!stored?.some((note) => note.id === "old-note"), "the stale pre-restore note write did not overwrite restored notes");
});

test("restoreBackup drains an in-flight auto-approve log save before importing the restored log", async () => {
  const inner = memoryStorage();
  const rule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-17T00:00:00.000Z" };
  await inner.set("autoApprove", [rule]);
  let logSets = 0;
  let started!: () => void;
  const logWriteStarted = new Promise<void>((resolve) => (started = resolve));
  let releaseWrite!: () => void;
  const release = new Promise<void>((resolve) => (releaseWrite = resolve));
  const target: Storage = {
    kind: inner.kind,
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "autoApproveLog") {
        logSets += 1;
        if (logSets === 1) {
          started();
          await release;
        }
      }
      await inner.set(key, value);
    },
  };
  const gate = new RestoreGate();
  const h = createServices(target, gate);
  h.manager.list = [agent([{ id: "p1", kind: "tool", name: "Read", input: { file_path: "/tmp/old" } }])];
  await loadServices(h.services);
  await logWriteStarted;

  const restoring = restoreBackup(
    h.services,
    backupWith({
      autoApproveLog: [{ at: "2026-12-18T00:00:00.000Z", ruleId: "restored-rule", hostId: "h1", agentId: "a1", agentTitle: null, tool: "Read", summary: "restored-log" }],
    }),
  );
  await tick();
  assert.equal(logSets, 1, "the restored log has not been written while the old log save is still in flight");
  releaseWrite();
  await restoring;

  const stored = await inner.get<Array<{ summary: string }>>("autoApproveLog");
  assert.deepEqual(stored?.map((entry) => entry.summary), ["restored-log"]);
  assert.deepEqual(h.autoApprover.list().log.map((entry) => entry.summary), ["restored-log"]);
});

test("restore gate drains pre-restore host-state writes and drops stale events during restore", async () => {
  const inner = memoryStorage();
  const gate = new RestoreGate();
  let heldSets = 0;
  let started!: () => void;
  const writeStarted = new Promise<void>((resolve) => (started = resolve));
  let releaseWrite!: () => void;
  const release = new Promise<void>((resolve) => (releaseWrite = resolve));
  const target: Storage = {
    kind: inner.kind,
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "held") {
        heldSets += 1;
        if (heldSets === 1) {
          started();
          await release;
        }
      }
      await inner.set(key, value);
    },
  };
  const manager = new EventEmitter();
  bindHostStatePersistence(manager as any, target, gate);
  const stale = { "h1:a1": [{ id: "stale", text: "old", at: "2026-12-17T00:00:00.000Z" }] };
  const restored = { "h1:a1": [{ id: "restored", text: "new", at: "2026-12-18T00:00:00.000Z" }] };
  manager.emit("held", stale);
  await writeStarted;

  let imported = false;
  const restoring = gate.exclusive(async () => {
    imported = true;
    await inner.set("held", restored);
    // A stale event emitted while restore owns storage must not overwrite the restored value.
    manager.emit("held", stale);
  });
  await tick();
  assert.equal(imported, false, "exclusive restore waits for the active pre-restore write");
  releaseWrite();
  await restoring;
  assert.equal(heldSets, 1, "events during the exclusive section do not start new persistence writes");
  assert.deepEqual(await inner.get("held"), restored);
});

test("fail-closed rejects queued and later shared/exclusive entry points with 503 restore_gate_closed", async () => {
  const gate = new RestoreGate();
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  let release!: () => void;
  const releaseExclusive = new Promise<void>((resolve) => (release = resolve));
  const exclusive = gate.exclusive(async () => {
    entered();
    await releaseExclusive;
    gate.failClosed();
  });
  await started;
  const collect = (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: Error & { statusCode?: number; code?: string }) => error,
    );
  const queuedRun = collect(gate.run(() => "never"));
  const queuedOpen = collect(gate.waitUntilOpen());
  const queuedExclusive = collect(gate.exclusive(() => "never"));
  release();
  await exclusive;
  for (const error of await Promise.all([queuedRun, queuedOpen, queuedExclusive])) {
    assert.equal(error?.statusCode, 503);
    assert.equal(error?.code, "restore_gate_closed");
  }
  assert.equal(gate.runIfOpen(() => "dropped"), null);
  for (const error of await Promise.all([
    collect(gate.run(() => "never")),
    collect(gate.waitUntilOpen()),
    collect(gate.exclusive(() => "never")),
  ])) {
    assert.equal(error?.statusCode, 503);
    assert.equal(error?.code, "restore_gate_closed");
  }
});

test("restore gate queues new work, drains active work, and waits until open", async () => {
  const gate = new RestoreGate();
  let releaseActive!: () => void;
  const active = gate.run(() => new Promise<void>((resolve) => (releaseActive = resolve)));
  let exclusiveRan = false;
  let releaseExclusive!: () => void;
  const exclusive = gate.exclusive(async () => {
    exclusiveRan = true;
    await new Promise<void>((resolve) => (releaseExclusive = resolve));
  });
  await tick();
  assert.equal(exclusiveRan, false, "exclusive waits for active shared work");

  let queuedRan = false;
  const queued = gate.run(() => {
    queuedRan = true;
  });
  let opened = false;
  const openedPromise = gate.waitUntilOpen().then(() => (opened = true));
  assert.equal(gate.runIfOpen(() => "dropped"), null, "non-blocking persistence is dropped during restore");
  await tick();
  assert.equal(queuedRan, false);
  assert.equal(opened, false);

  releaseActive();
  await active;
  await tick();
  assert.equal(exclusiveRan, true);
  assert.equal(queuedRan, false, "queued work stays blocked until the exclusive section ends");
  assert.equal(opened, false);

  releaseExclusive();
  await Promise.all([exclusive, queued, openedPromise]);
  assert.equal(queuedRan, true);
  assert.equal(opened, true);
});
