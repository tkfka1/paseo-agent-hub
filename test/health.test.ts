import { test } from "node:test";
import assert from "node:assert/strict";
import { readiness } from "../server/health.ts";
import { faultyStorage } from "./faultStorage.ts";
import { memoryStorage } from "./helpers.ts";

test("readiness reports ok when storage answers", async () => {
  const storage = memoryStorage();
  await storage.set("settings", { theme: "dark" });
  assert.deepEqual(await readiness(storage), { ok: true, storage: "memory" });
});

test("readiness reports the storage error instead of throwing", async () => {
  const storage = faultyStorage(memoryStorage(), { get: (key) => key === "settings" && new Error("database is unreachable") });
  assert.deepEqual(await readiness(storage), { ok: false, storage: "memory+faulty", error: "database is unreachable" });
});
