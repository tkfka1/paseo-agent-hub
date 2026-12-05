import { test } from "node:test";
import assert from "node:assert/strict";
import { AttemptLimiter, readCookie } from "../server/auth.ts";

test("limiter allows `limit` attempts per window and per key", () => {
  const limiter = new AttemptLimiter(3, 60_000);
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow("ip-a")), [true, true, true, false]);
  assert.equal(limiter.allow("ip-b"), true);
});

test("readCookie finds one cookie among several", () => {
  assert.equal(readCookie("a=1; agent_hub_session=abc; b=2", "agent_hub_session"), "abc");
  assert.equal(readCookie(undefined, "x"), undefined);
});
