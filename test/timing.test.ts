import { test } from "node:test";
import assert from "node:assert/strict";
import { formatDuration, turnTiming, type Agent } from "../web/types.ts";

test("durations read naturally", () => {
  assert.equal(formatDuration(45_000), "45초");
  assert.equal(formatDuration(192_000), "3분 12초");
  assert.equal(formatDuration(48 * 60_000), "48분");
  assert.equal(formatDuration(65 * 60_000), "1시간 5분");
});

test("running agents show minutes so far, finished ones how long the turn took", () => {
  const now = Date.parse("2026-12-07T10:15:30Z");
  const running = { status: "running", turnStartedAt: "2026-12-07T10:03:00Z" } as Agent;
  assert.equal(turnTiming(running, now)?.text, "12분째");
  const done = { status: "idle", lastTurn: { startedAt: "2026-12-07T10:00:00Z", endedAt: "2026-12-07T10:03:12Z" } } as Agent;
  assert.equal(turnTiming(done, now)?.text, "3분 12초 걸림");
  assert.equal(turnTiming({ status: "idle" } as Agent, now), null);
});

test("an agent whose turn ended but whose background work runs is still running, not finished", async () => {
  const { bucketOf, statusLabel } = await import("../web/types.ts");
  const a = { status: "idle", pendingPermissions: [], requiresAttention: true, attentionReason: "finished", backgroundRunning: 2 } as unknown as Agent;
  assert.equal(bucketOf(a), "running");
  assert.equal(statusLabel(a), "백그라운드 실행 2");
  assert.equal(bucketOf({ ...a, backgroundRunning: 0 }), "attention");
  assert.equal(bucketOf({ ...a, pendingPermissions: [{}] } as Agent), "attention");
});
