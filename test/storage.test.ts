import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "../server/storage.ts";
import { redactDatabaseUrl } from "./dbUrl.ts";

const open = (dataDir: string, encryptionKey: string | null) =>
  openStorage({ databaseUrl: null, oracle: null, dataDir, encryptionKey, log: () => {} });

test("file storage round-trips values and encrypts at rest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-test-"));
  try {
    const storage = await open(dir, "secret-key");
    assert.equal(await storage.get("missing"), undefined);
    await storage.set("hosts", [{ id: "h1", connection: "tcp://pw@host:1" }]);
    assert.deepEqual(await storage.get("hosts"), [{ id: "h1", connection: "tcp://pw@host:1" }]);
    const raw = await readFile(join(dir, "hosts.json"), "utf8");
    assert.match(raw, /^enc:v1:/);
    assert.doesNotMatch(raw, /pw@host/);
    await assert.rejects((await open(dir, "other-key")).get("hosts"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Real databases: set HUB_TEST_DATABASE_URLS to a space-separated list of URLs (see README "Storage").
for (const url of (process.env.HUB_TEST_DATABASE_URLS ?? "").split(/\s+/).filter(Boolean)) {
  const label = redactDatabaseUrl(url);
  test(`database storage: ${label}`, async () => {
    const opts = { databaseUrl: url, oracle: null, dataDir: "/nonexistent", log: () => {}, oracleKeepAliveMs: 3_600_000 };
    const key = `test-${Date.now().toString(36)}`;
    const bigKey = `${key}-big`;
    try {
      const s = await openStorage({ ...opts, encryptionKey: "k1" });
      try {
        assert.equal(await s.get(`${key}-missing`), undefined);
        await s.set(key, { a: 1 });
        await s.set(key, { a: 2, text: "한글 😀 'quotes' \"double\"" });
        assert.deepEqual(await s.get(key), { a: 2, text: "한글 😀 'quotes' \"double\"" });
        // Past the 32 KB string-bind limits some drivers have, and past a megabyte.
        const big = "가나다라😀".repeat(250_000);
        await s.set(bigKey, { big });
        assert.equal(((await s.get<{ big: string }>(bigKey))!).big.length, big.length);
      } finally {
        await s.close();
      }
      const again = await openStorage({ ...opts, encryptionKey: "k1" });
      try {
        assert.equal((await again.get<{ a: number }>(key))!.a, 2);
      } finally {
        await again.close();
      }
      const wrong = await openStorage({ ...opts, encryptionKey: "other" });
      try {
        await assert.rejects(async () => wrong.get(key), (error: unknown) => error instanceof Error);
      } finally {
        await wrong.close();
      }
    } finally {
      const cleaner = await openStorage({ ...opts, encryptionKey: "k1" });
      try {
        await cleaner.delete(key);
        await cleaner.delete(bigKey);
      } finally {
        await cleaner.close();
      }
    }
  });
}

test("sqlite storage in a file, and URL forms", async () => {
  const { sqlitePath, oracleFromUrl } = await import("../server/storage.ts");
  assert.equal(sqlitePath("sqlite:///var/lib/hub.db"), "/var/lib/hub.db");
  assert.equal(sqlitePath("sqlite:data/hub.db"), "data/hub.db");
  assert.equal(sqlitePath("sqlite::memory:"), ":memory:");
  assert.deepEqual(oracleFromUrl("oracle://hub:p%40ss@db.example:1521/FREEPDB1"), { user: "hub", password: "p@ss", connectString: "db.example:1521/FREEPDB1" });
  assert.deepEqual(oracleFromUrl("oracle://admin:pw@mydb_low?wallet=/w&walletPassword=x"), { user: "admin", password: "pw", connectString: "mydb_low", walletDir: "/w", walletPassword: "x" });
  const dir = await mkdtemp(join(tmpdir(), "hub-sqlite-"));
  try {
    const url = `sqlite://${join(dir, "sub", "hub.db")}`;
    const s = await openStorage({ databaseUrl: url, oracle: null, dataDir: dir, encryptionKey: "k", log: () => {} });
    assert.equal(s.kind, "sqlite");
    await s.set("hosts", [{ id: "h1", connection: "tcp://pw@host:1" }]);
    await s.close();
    const again = await openStorage({ databaseUrl: url, oracle: null, dataDir: dir, encryptionKey: "k", log: () => {} });
    assert.deepEqual(await again.get("hosts"), [{ id: "h1", connection: "tcp://pw@host:1" }]);
    await again.delete("hosts");
    assert.equal(await again.get("hosts"), undefined);
    await again.close();
    assert.doesNotMatch(await readFile(join(dir, "sub", "hub.db"), "latin1"), /pw@host/);
    await assert.rejects(openStorage({ databaseUrl: "nosuch://x", oracle: null, dataDir: dir, encryptionKey: null, log: () => {} }), /must start with/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file storage keeps concurrent writes ordered/whole, snapshots values, and cleans up", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-concurrent-"));
  try {
    const storage = await open(dir, "secret-key");
    const values = Array.from({ length: 40 }, (_, i) => ({ i, text: Array.from({ length: 500 }, (_, j) => `${i}:${j}`).join(",") }));
    await Promise.all(values.map((value) => storage.set("hosts", value)));
    const got = await storage.get("hosts");
    assert.deepEqual(got, values[values.length - 1], "writes to one key commit in call order");

    const mutable = { i: 99, text: "before mutation" };
    const pending = storage.set("hosts", mutable);
    mutable.text = "after mutation";
    await pending;
    assert.deepEqual(await storage.get("hosts"), { i: 99, text: "before mutation" }, "the value is snapshotted before the first await");
    await Promise.all([storage.set("hosts", { a: 1 }), storage.set("boards", { b: 2 })]);
    assert.deepEqual(await storage.get("hosts"), { a: 1 });
    assert.deepEqual(await storage.get("boards"), { b: 2 });

    const p1 = storage.set("hosts", { step: 1 });
    const p2 = storage.set("hosts", { step: 2 });
    const p3 = storage.delete("hosts");
    await Promise.all([p1, p2, p3]);
    assert.equal(await storage.get("hosts"), undefined, "delete is ordered after earlier writes");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), [], "temporary files are renamed or cleaned up");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file storage tightens permissions, cleans stale temp files and fails atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-perms-"));
  try {
    await chmod(dir, 0o755);
    const stale = join(dir, "hosts.json.123.deadbeef.tmp");
    const oldStyle = join(dir, "boards.json.123.tmp");
    const fresh = join(dir, "settings.json.456.cafebabe.tmp");
    for (const file of [stale, oldStyle, fresh]) await writeFile(file, "partial");
    const old = new Date(Date.now() - 2 * 3_600_000);
    await utimes(stale, old, old);
    await utimes(oldStyle, old, old);

    const storage = await open(dir, "secret-key");
    assert.equal((await stat(dir)).mode & 0o777, 0o700, "directory mode is tightened to private");
    assert.deepEqual((await readdir(dir)).sort(), [fresh.slice(dir.length + 1)], "only stale temp files are removed");
    await rm(fresh);
    await storage.set("hosts", [{ id: "h1" }]);
    assert.equal((await stat(join(dir, "hosts.json"))).mode & 0o777, 0o600, "stored files are private");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await assert.rejects(storage.set("hosts", circular), /circular/i);
    assert.deepEqual(await storage.get("hosts"), [{ id: "h1" }], "a failed write leaves the previous value intact");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), [], "no temp file remains after a failed write");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("copy-storage moves every key, thumbnails included, and refuses to overwrite", async () => {
  const { copyStorage } = await import("../server/copy-storage.ts");
  const dir = await mkdtemp(join(tmpdir(), "hub-copy-"));
  try {
    const from = await open(join(dir, "files"), "k");
    await from.set("hosts", [{ id: "h1" }]);
    await from.set("records-notes", [{ id: "n1" }]);
    await from.set("thumbs-index", ["m1"]);
    await from.set("thumb-m1", ["data:image/png;base64,AA"]);
    await from.set("auditLog", [{ id: "a_1", at: "2026-12-17T00:00:00.000Z", action: "host.added", actor: "token" }]);
    const to = await openStorage({ databaseUrl: `sqlite://${join(dir, "hub.db")}`, oracle: null, dataDir: dir, encryptionKey: "k", log: () => {} });
    assert.deepEqual(await copyStorage(from, to), { keys: 5 });
    assert.deepEqual(await to.get("thumb-m1"), ["data:image/png;base64,AA"]);
    assert.deepEqual((await to.get("auditLog") as Array<{ action: string }>).map((entry) => entry.action), ["host.added"], "audit history migrates with state");
    await assert.rejects(copyStorage(from, to), /already has saved hosts/);
    await to.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
