import { test } from "node:test";
import assert from "node:assert/strict";
import { Automation, isDue, usageHits, zoned } from "../server/automation.ts";
import { RestoreGate } from "../server/restoreGate.ts";
import type { Storage } from "../server/storage.ts";
import { faultyStorage } from "./faultStorage.ts";
import { memoryStorage } from "./helpers.ts";

const s = (patch: any = {}) => ({ id: "s", enabled: true, agent: "h:a", text: "보고해", time: "09:00", days: [], mode: "queue", ...patch });
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("schedules: due at the minute in the hub's time zone, by weekday or once, not twice", () => {
  const at = new Date("2026-12-08T00:00:20Z"); // Tue 09:00 Seoul
  assert.deepEqual(zoned(at, "Asia/Seoul"), { date: "2026-12-08", time: "09:00", day: 2 });
  assert.equal(isDue(s() as any, at, "Asia/Seoul"), true);
  assert.equal(isDue(s({ days: [1, 3] }) as any, at, "Asia/Seoul"), false, "not on Tuesday");
  assert.equal(isDue(s({ days: [2] }) as any, at, "Asia/Seoul"), true);
  assert.equal(isDue(s({ lastRun: "2026-12-08 09:00" }) as any, at, "Asia/Seoul"), false, "already ran this minute");
  assert.equal(isDue(s({ once: "2026-12-09" }) as any, at, "Asia/Seoul"), false);
  assert.equal(isDue(s({ once: "2026-12-08", days: [5] }) as any, at, "Asia/Seoul"), true, "once ignores weekdays");
  assert.equal(isDue(s({ enabled: false }) as any, at, "Asia/Seoul"), false);
  assert.equal(isDue(s() as any, at, "UTC"), false, "00:00 in UTC");
});

test("usage warnings: over the threshold, the same account once, again only after a reset", async () => {
  const hosts = (used: number, reset: string) => [
    { label: "A", providers: [{ providerId: "claude", displayName: "Claude (me@x.com)", windows: [{ label: "Session", usedPct: used, resetsAt: reset }, { label: "Weekly", usedPct: 15 }] }] },
    { label: "B", providers: [{ providerId: "claude", displayName: "Claude (me@x.com)", windows: [{ label: "Session", usedPct: used, resetsAt: reset }] }] },
  ];
  assert.equal(usageHits(hosts(95, "r1"), 90).length, 1);
  assert.equal(usageHits(hosts(80, "r1"), 90).length, 0);
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  let data = hosts(95, "r1");
  const pushes: string[] = [];
  const a = new Automation(storage, {} as any, { usage: async () => data, push: async (p) => pushes.push(p.body), onChange: () => {}, log: () => {} });
  await a.load();
  assert.equal((await a.checkUsage()).length, 1);
  assert.equal((await a.checkUsage()).length, 0, "not again for the same window");
  data = hosts(96, "2026-12-08T11:50:00.4Z");
  await a.checkUsage();
  data = hosts(96, "2026-12-08T11:50:01.9Z");
  assert.equal((await a.checkUsage()).length, 0, "a reset time that moved by a second is the same window");
  data = hosts(97, "r2");
  assert.equal((await a.checkUsage()).length, 1, "again after the limit reset");
  assert.equal(pushes.length, 3, "r1, the 11:50 window once, r2");
  assert.match(pushes[0], /Claude \(me@x\.com\) · Session 95%/);
  await a.set({ usageAlert: { enabled: false, threshold: 90 } });
  data = hosts(99, "r3");
  assert.equal((await a.checkUsage()).length, 0, "off");
});

test("schedules run through the host and a one-off turns itself off", async () => {
  const sent: string[] = [];
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  const manager: any = { connection: (h: string) => ({ send: async (id: string, text: string) => void sent.push(`${h}/${id}: ${text}`) }) };
  const a = new Automation(storage, manager, { usage: async () => [], push: async () => {}, onChange: () => {}, log: () => {} });
  await a.load();
  await a.set({ schedules: [s({ id: "", once: "2026-12-08" }) as any, s({ id: "x", time: "10:00" }) as any] });
  const at = new Date("2026-12-08T00:00:20Z");
  assert.equal(await a.runSchedules(at), 1);
  assert.equal(await a.runSchedules(at), 0);
  assert.equal(await a.runSchedules(new Date("2026-12-08T00:01:20Z")), 0, "an adjacent minute does not run the schedule");
  assert.deepEqual(sent, ["h/a: 보고해"]);
  const saved = (mem.get("automation") as any).schedules;
  assert.equal(saved[0].enabled, false);
  assert.equal(saved[0].lastResult, "보냄");
  assert.ok(saved[0].id);
});

test("Automation serializes concurrent config, schedule, and usage mutations", async () => {
  const inner = memoryStorage();
  let automationSets = 0;
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));
  let firstRelease!: () => void;
  const release = new Promise<void>((resolve) => (firstRelease = resolve));
  const storage: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "automation") {
        automationSets += 1;
        if (automationSets === 1) {
          firstStarted();
          await release;
        }
      }
      await inner.set(key, value);
    },
  };
  let sendStarted!: () => void;
  let sendStartedPromise = new Promise<void>((resolve) => (sendStarted = resolve));
  let sendRelease!: () => void;
  let sendReleasePromise = new Promise<void>((resolve) => (sendRelease = resolve));
  const sent: string[] = [];
  const manager = {
    connection: (hostId: string) => ({
      send: async (agentId: string, text: string) => {
        sendStarted();
        await sendReleasePromise;
        sent.push(`${hostId}/${agentId}:${text}`);
      },
    }),
  };
  const pushes: unknown[] = [];
  let usageData: Array<{ label: string; providers: any[] }> = [];
  const hooks = {
    usage: async () => {
      await tick();
      return usageData;
    },
    push: async (payload: unknown) => void pushes.push(payload),
    onChange: () => {},
    log: () => {},
  };
  const automation = new Automation(storage, manager as any, hooks, new RestoreGate());
  await automation.load();

  const firstSet = automation.set({ timeZone: "UTC" });
  await started;
  const secondSet = automation.set({ usageAlert: { enabled: false, threshold: 80 } });
  await tick();
  assert.equal(automationSets, 1, "the second config mutation waits for the first write");
  firstRelease();
  const [, merged] = await Promise.all([firstSet, secondSet]);
  assert.equal(merged.timeZone, "UTC");
  assert.deepEqual(merged.usageAlert, { enabled: false, threshold: 80 });
  const storedConfig = await inner.get<any>("automation");
  assert.equal(storedConfig.timeZone, "UTC");
  assert.deepEqual(storedConfig.usageAlert, { enabled: false, threshold: 80 });

  await automation.set({
    timeZone: "UTC",
    usageAlert: { enabled: true, threshold: 90 },
    schedules: [s({ id: "s1", time: "09:00" }) as any],
  });
  sendStartedPromise = new Promise<void>((resolve) => (sendStarted = resolve));
  sendReleasePromise = new Promise<void>((resolve) => (sendRelease = resolve));
  const running = automation.runSchedules(new Date("2026-12-08T09:00:20Z"));
  await sendStartedPromise;
  const editing = automation.set({ timeZone: "Asia/Seoul" });
  await tick();
  assert.deepEqual(sent, [], "the schedule send is still in flight");
  const edited = await editing;
  assert.equal(edited.timeZone, "Asia/Seoul", "a config edit completes while the schedule send is in flight");
  sendRelease();
  const ran = await running;
  assert.equal(ran, 1);
  assert.equal(automation.get().timeZone, "Asia/Seoul");
  const storedAfterSchedule = await inner.get<any>("automation");
  assert.equal(storedAfterSchedule.timeZone, "Asia/Seoul", "the schedule commit does not overwrite the concurrent edit");
  assert.equal(storedAfterSchedule.schedules[0].lastRun, "2026-12-08 09:00");
  assert.equal(storedAfterSchedule.schedules[0].lastResult, "보냄");
  assert.deepEqual(sent, ["h/a:보고해"]);

  usageData = [
    {
      label: "H",
      providers: [
        { providerId: "claude", displayName: "Claude", windows: [{ label: "Session", usedPct: 95, resetsAt: "2026-12-18T10:30:00.000Z" }] },
      ],
    },
  ];
  pushes.length = 0;
  const [firstHits, secondHits] = await Promise.all([automation.checkUsage(), automation.checkUsage()]);
  assert.equal(firstHits.length + secondHits.length, 1, "only one concurrent usage check sends the alert");
  assert.equal(pushes.length, 1);
});

test("Automation background timer failures are logged without unhandled rejections", async (t) => {
  const inner = memoryStorage();
  let fail = false;
  const storage = faultyStorage(inner, {
    set: (key) => (fail && (key === "automation" || key === "automation-sent") ? new Error(`ENOSPC ${key}`) : false),
  });
  const logs: string[] = [];
  const automation = new Automation(
    storage,
    { connection: () => ({ send: async () => {} }) } as any,
    {
      usage: async () => [
        {
          label: "H",
          providers: [
            { providerId: "claude", displayName: "Claude", windows: [{ label: "Session", usedPct: 95, resetsAt: "2026-12-18T10:30:00.000Z" }] },
          ],
        },
      ],
      push: async () => {},
      onChange: () => {},
      log: (msg) => void logs.push(msg),
    },
    new RestoreGate(),
  );
  await automation.load();
  await automation.set({
    timeZone: "UTC",
    usageAlert: { enabled: true, threshold: 90 },
    schedules: [s({ id: "s1", time: "09:00" }) as any],
  });
  fail = true;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.parse("2026-12-08T08:59:20Z") });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    automation.start();
    t.mock.timers.tick(40_200);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(19_800);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.ok(logs.includes("schedule failed"), `logs: ${JSON.stringify(logs)}`);
  assert.ok(logs.includes("usage check failed"), `logs: ${JSON.stringify(logs)}`);
});
