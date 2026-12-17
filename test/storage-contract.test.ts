import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage, type Storage } from "../server/storage.ts";
import { redactDatabaseUrl } from "./dbUrl.ts";

export function contractKeys(prefix: string) {
  const boundaryBase = `${prefix}-boundary-`;
  assert.ok(boundaryBase.length <= 64, "test prefix must leave room for a 64-char boundary key");
  return {
    main: `${prefix}-a`,
    other: `${prefix}-b`,
    same: `${prefix}-same`,
    big: `${prefix}-big`,
    deleted: `${prefix}-delete`,
    nullValue: `${prefix}-null`,
    boundary: boundaryBase + "x".repeat(64 - boundaryBase.length),
    missing: `${prefix}-missing`,
  };
}

export async function contract(options: {
  open: () => Promise<Storage>;
  reopen?: () => Promise<Storage>;
  wrongKeyOpen?: () => Promise<Storage>;
  keys: ReturnType<typeof contractKeys>;
  cleanup: () => Promise<void>;
}) {
  const { open, reopen, wrongKeyOpen, keys, cleanup } = options;
  assert.ok(Object.values(keys).every((k) => k.length <= 64), "database keys fit VARCHAR(64)");
  assert.equal(keys.boundary.length, 64, "boundary key exercises the full key limit");
  const unicode = { text: "한글 😀 'quotes' \"double\"\nline", n: 42, bool: true, nullValue: null, list: [1, "two", { three: 3 }] };
  let active: Storage | null = null;
  const closeActive = async () => {
    if (!active) return;
    const storage = active;
    active = null;
    await storage.close();
  };
  try {
    active = await open();
    const first = active;
    try {
      assert.equal(await active.get(keys.missing), undefined, "missing keys read as undefined");
      assert.equal(await active.get(""), undefined, "empty key is not a value");
      await active.set(keys.main, unicode);
      assert.deepEqual(await active.get(keys.main), unicode);
      await active.set(keys.other, { nested: { deep: [true, false, null] } });
      await active.set(keys.main, { replaced: true });
      assert.deepEqual(await active.get(keys.main), { replaced: true }, "same key overwrites the whole document");
      assert.deepEqual(await active.get(keys.other), { nested: { deep: [true, false, null] } }, "other keys are untouched");
      await active.set(keys.nullValue, null);
      assert.equal(await active.get(keys.nullValue), null, "null is a stored value, not a missing key");
      await active.set(keys.boundary, { boundary: true });
      assert.deepEqual(await active.get(keys.boundary), { boundary: true }, "64-char boundary key round-trips");

      // Concurrent writes from one process must leave a complete value, not a mixed one.
      const writes = Array.from({ length: 12 }, (_, i) => ({ i, body: `${i}:`.repeat(500) }));
      await Promise.all(writes.map((w) => active!.set(keys.same, w)));
      const gotSame = await active.get<{ i: number; body: string }>(keys.same);
      assert.ok(gotSame && writes.some((w) => JSON.stringify(w) === JSON.stringify(gotSame)), "concurrent overwrite stays whole");
      await Promise.all([active.set(keys.main, { concurrent: 0 }), active.set(keys.other, { concurrent: 1 })]);
      assert.deepEqual(await active.get(keys.main), { concurrent: 0 });
      assert.deepEqual(await active.get(keys.other), { concurrent: 1 });

      // Multi-megabyte value past the 32 KB string-bind limits some drivers have.
      const big = "가나다라😀".repeat(220_000);
      assert.ok(Buffer.byteLength(big, "utf8") > 3_000_000, "large fixture is multi-megabyte");
      await active.set(keys.big, { big });
      const gotBig = await active.get<{ big: string }>(keys.big);
      assert.equal(gotBig!.big, big, "large value round-trips exactly");
      assert.equal(Buffer.byteLength(gotBig!.big, "utf8"), Buffer.byteLength(big, "utf8"));

      // Delete contract: delete removes the key, missing deletes are idempotent, reopen keeps it gone.
      await active.set(keys.deleted, { remove: "me" });
      assert.deepEqual(await active.get(keys.deleted), { remove: "me" });
      await active.delete(keys.deleted);
      assert.equal(await active.get(keys.deleted), undefined, "delete makes get return undefined");
      await active.delete(keys.deleted);
      await active.delete(keys.missing);
    } finally {
      await closeActive();
    }

    await assert.rejects(() => first.get(keys.main), (error: unknown) => error instanceof Error, "reads after close reject");

    if (reopen) {
      active = await reopen();
      try {
        assert.deepEqual(await active.get(keys.main), { concurrent: 0 }, "saved values survive a reopen");
        assert.deepEqual(await active.get(keys.other), { concurrent: 1 });
        assert.equal(await active.get(keys.nullValue), null);
        assert.deepEqual(await active.get(keys.boundary), { boundary: true });
        assert.equal(await active.get(keys.deleted), undefined, "deleted keys stay deleted after reopen");
      } finally {
        await closeActive();
      }
    }
    if (wrongKeyOpen) {
      const wrong = await wrongKeyOpen();
      try {
        await assert.rejects(() => wrong.get(keys.main), (error: unknown) => error instanceof Error, "a different encryption key is rejected");
      } finally {
        await wrong.close();
      }
    }
  } finally {
    await closeActive();
    await cleanup();
  }
}

const suffix = () => `${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;

test("contract: file storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-contract-file-"));
  const opts = { databaseUrl: null, oracle: null, dataDir: dir, encryptionKey: "file-key", log: () => {} };
  const open = () => openStorage(opts);
  try {
    await contract({
      open,
      reopen: open,
      wrongKeyOpen: () => openStorage({ ...opts, encryptionKey: "wrong-key" }),
      keys: contractKeys(`file-${suffix()}`),
      cleanup: async () => {},
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("contract: sqlite storage", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-contract-sqlite-"));
  const opts = { databaseUrl: `sqlite://${join(dir, "hub.db")}`, oracle: null, dataDir: dir, encryptionKey: "sqlite-key", log: () => {} };
  const open = () => openStorage(opts);
  try {
    await contract({
      open,
      reopen: open,
      wrongKeyOpen: () => openStorage({ ...opts, encryptionKey: "wrong-key" }),
      keys: contractKeys(`sqlite-${suffix()}`),
      cleanup: async () => {},
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Real databases in CI or locally: HUB_TEST_DATABASE_URLS is a space-separated list of URLs.
for (const url of (process.env.HUB_TEST_DATABASE_URLS ?? "").split(/\s+/).filter(Boolean)) {
  const label = redactDatabaseUrl(url);
  test(`contract: database ${label}`, async () => {
    const opts = { databaseUrl: url, oracle: null, dataDir: "/nonexistent", encryptionKey: "db-key", log: () => {}, oracleKeepAliveMs: 3_600_000 };
    const keys = contractKeys(`c${suffix()}`);
    const open = () => openStorage(opts);
    await contract({
      open,
      reopen: open,
      wrongKeyOpen: () => openStorage({ ...opts, encryptionKey: "wrong-key" }),
      keys,
      cleanup: async () => {
        const cleaner = await openStorage(opts);
        try {
          for (const key of Object.values(keys)) await cleaner.delete(key);
        } finally {
          await cleaner.close();
        }
      },
    });
  });
}

test("database URL redaction hides userinfo, query secrets and fragments", () => {
  const oracle = redactDatabaseUrl("oracle://admin:topsecret@db.example:1521/FREEPDB1?wallet=/private/wallet&walletPassword=wallet-secret#fragment");
  assert.equal(oracle, "oracle://…@db.example:1521/FREEPDB1?…");
  assert.ok(!oracle.includes("topsecret") && !oracle.includes("wallet-secret") && !oracle.includes("/private/wallet"));
  assert.ok(!redactDatabaseUrl("postgres://user:pass@host:5432/db?sslmode=require&password=leak").includes("leak"));
  assert.equal(redactDatabaseUrl("not a url"), "<invalid database url>");
});
