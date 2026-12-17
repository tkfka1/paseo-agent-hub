import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage, type Storage } from "../server/storage.ts";

/** Every backend must satisfy the same storage contract. */
async function contract(open: () => Promise<Storage>, cleanup: () => Promise<void>, keyPrefix: string, reopen?: () => Promise<Storage>) {
  const keys = [`${keyPrefix}-a`, `${keyPrefix}-b`, `${keyPrefix}-same`, `${keyPrefix}-big`];
  assert.ok(keys.every((k) => k.length <= 64), "database keys fit VARCHAR(64)");
  let s = await open();
  try {
    assert.equal(await s.get(`${keyPrefix}-missing`), undefined, "missing keys read as undefined");
    await s.set(keys[0], { text: "한글 😀 'quotes' \"double\"\nline", n: 42, bool: true, nullValue: null, list: [1, "two", { three: 3 }] });
    assert.deepEqual(await s.get(keys[0]), { text: "한글 😀 'quotes' \"double\"\nline", n: 42, bool: true, nullValue: null, list: [1, "two", { three: 3 }] });
    await s.set(keys[1], { nested: { deep: [true, false, null] } });
    await s.set(keys[0], { replaced: true });
    assert.deepEqual(await s.get(keys[0]), { replaced: true }, "same key overwrites the whole document");
    assert.deepEqual(await s.get(keys[1]), { nested: { deep: [true, false, null] } }, "other keys are untouched");
    assert.equal(await s.get(""), undefined, "empty key is not a value");

    // Concurrent writes from one process must leave a complete value, not a mixed one.
    const writes = Array.from({ length: 12 }, (_, i) => ({ i, body: `${i}:`.repeat(500) }));
    await Promise.all(writes.map((w) => s.set(keys[2], w)));
    const gotSame = await s.get<{ i: number; body: string }>(keys[2]);
    assert.ok(gotSame && writes.some((w) => JSON.stringify(w) === JSON.stringify(gotSame)), "concurrent overwrite stays whole");
    await Promise.all(keys.slice(0, 2).map((k, i) => s.set(k, { concurrent: i })));
    assert.deepEqual(await s.get(keys[0]), { concurrent: 0 });
    assert.deepEqual(await s.get(keys[1]), { concurrent: 1 });

    // Past the 32 KB string-bind limits some drivers have.
    const big = "가나다라😀".repeat(220_000);
    await s.set(keys[3], { big });
    assert.equal((await s.get<{ big: string }>(keys[3]))!.big.length, big.length);
  } finally {
    await s.close();
  }
  if (reopen) {
    s = await reopen();
    try {
      assert.deepEqual(await s.get(keys[0]), { concurrent: 0 }, "saved values survive a reopen");
      assert.deepEqual(await s.get(keys[1]), { concurrent: 1 });
    } finally {
      await s.close();
    }
  }
  await cleanup();
}

test("contract: file storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-contract-file-"));
  const opts = { databaseUrl: null, oracle: null, dataDir: dir, encryptionKey: "file-key", log: () => {} };
  const open = () => openStorage(opts);
  await contract(open, () => rm(dir, { recursive: true, force: true }), `file-${Date.now().toString(36)}`, open);
});

test("contract: sqlite storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-contract-sqlite-"));
  const opts = { databaseUrl: `sqlite://${join(dir, "hub.db")}`, oracle: null, dataDir: dir, encryptionKey: "sqlite-key", log: () => {} };
  const open = () => openStorage(opts);
  await contract(open, () => rm(dir, { recursive: true, force: true }), `sqlite-${Date.now().toString(36)}`, open);
});

// Real databases in CI or locally: HUB_TEST_DATABASE_URLS is a space-separated list of URLs.
for (const url of (process.env.HUB_TEST_DATABASE_URLS ?? "").split(/\s+/).filter(Boolean)) {
  const label = url.replace(/\/\/[^@/]*@/, "//…@");
  test(`contract: database ${label}`, async () => {
    const opts = { databaseUrl: url, oracle: null, dataDir: "/nonexistent", encryptionKey: "db-key", log: () => {}, oracleKeepAliveMs: 3_600_000 };
    const open = () => openStorage(opts);
    const prefix = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    await contract(open, async () => {}, prefix, open);
    // The same database refuses data with a different encryption key.
    const wrong = await openStorage({ ...opts, encryptionKey: "wrong-key" });
    try {
      await assert.rejects(async () => wrong.get(`${prefix}-a`));
    } finally {
      await wrong.close();
    }
  });
}
