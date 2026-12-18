import { test } from "node:test";
import assert from "node:assert/strict";
import { HubSettingsStore } from "../server/settings.ts";
import { RestoreGate } from "../server/restoreGate.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";

test("overlapping settings updates serialize and keep both changes", async () => {
  const inner = memoryStorage();
  let sets = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  const storage: Storage = {
    kind: "delayed",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "settings") {
        sets += 1;
        if (sets === 1) await firstGate;
      }
      await inner.set(key, value);
    },
  };
  let filter: Record<string, boolean> | null = null;
  const settings = new HubSettingsStore(storage, (value) => (filter = value.notify));
  await settings.load();

  const first = settings.update({ notify: { permission: false } });
  const second = settings.update({ notify: { finished: false } });
  releaseFirst();
  await Promise.all([first, second]);

  const expected = { permission: false, finished: false, error: true, updates: true };
  assert.deepEqual(settings.get().notify, expected);
  assert.deepEqual(await inner.get("settings"), { notify: expected });
  assert.deepEqual(filter, expected);
});

test("settings update commits in-memory state and notifier filter when the write committed despite a sync error", async () => {
  const inner = memoryStorage();
  const storage: Storage = {
    kind: "committed-faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      await inner.set(key, value);
      if (key === "settings") throw Object.assign(new Error("directory sync failed"), { committed: true });
    },
  };
  const warnings: string[] = [];
  let filter: Record<string, boolean> | null = null;
  const settings = new HubSettingsStore(
    storage,
    (value) => (filter = value.notify),
    new RestoreGate(),
    (msg) => warnings.push(msg),
  );
  await settings.load();

  const value = await settings.update({ notify: { updates: false } });
  const expected = { permission: true, finished: true, error: true, updates: false };
  assert.deepEqual(value.notify, expected);
  assert.deepEqual(settings.get().notify, expected);
  assert.deepEqual(filter, expected);
  assert.deepEqual(await inner.get("settings"), { notify: expected });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /committed/);
});
