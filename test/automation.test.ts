import { test } from "node:test";
import assert from "node:assert/strict";
import { Automation, isDue, usageHits, zoned } from "../server/automation.ts";

const s = (patch: any = {}) => ({ id: "s", enabled: true, agent: "h:a", text: "보고해", time: "09:00", days: [], mode: "queue", ...patch });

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
