import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStorage } from "../server/storage.ts";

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
  const label = url.replace(/\/\/[^@/]*@/, "//…@");
  test(`database storage: ${label}`, async () => {
    const opts = { databaseUrl: url, oracle: null, dataDir: "/nonexistent", log: () => {}, oracleKeepAliveMs: 3_600_000 };
    const key = `test-${Date.now().toString(36)}`;
    const s = await openStorage({ ...opts, encryptionKey: "k1" });
    try {
      assert.equal(await s.get(`${key}-missing`), undefined);
      await s.set(key, { a: 1 });
      await s.set(key, { a: 2, text: "한글 😀 'quotes' \"double\"" });
      assert.deepEqual(await s.get(key), { a: 2, text: "한글 😀 'quotes' \"double\"" });
      // Past the 32 KB string-bind limits some drivers have, and past a megabyte.
      const big = "가나다라😀".repeat(250_000);
      await s.set(`${key}-big`, { big });
      assert.equal(((await s.get<{ big: string }>(`${key}-big`))!).big.length, big.length);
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
      await assert.rejects(async () => wrong.get(key));
    } finally {
      await wrong.close();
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
    await again.close();
    assert.doesNotMatch(await readFile(join(dir, "sub", "hub.db"), "latin1"), /pw@host/);
    await assert.rejects(openStorage({ databaseUrl: "nosuch://x", oracle: null, dataDir: dir, encryptionKey: null, log: () => {} }), /must start with/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file storage keeps concurrent writes whole and leaves no temp files behind", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-concurrent-"));
  try {
    const storage = await open(dir, "secret-key");
    const values = Array.from({ length: 40 }, (_, i) => ({ i, text: Array.from({ length: 500 }, (_, j) => `${i}:${j}`).join(",") }));
    await Promise.all(values.map((value) => storage.set("hosts", value)));
    const got = await storage.get("hosts");
    assert.ok(values.some((value) => JSON.stringify(value) === JSON.stringify(got)), "the final value is one complete write, never a mix");
    assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith(".tmp")), [], "temporary files are renamed or cleaned up");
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
    const to = await openStorage({ databaseUrl: `sqlite://${join(dir, "hub.db")}`, oracle: null, dataDir: dir, encryptionKey: "k", log: () => {} });
    assert.deepEqual(await copyStorage(from, to), { keys: 4 });
    assert.deepEqual(await to.get("thumb-m1"), ["data:image/png;base64,AA"]);
    await assert.rejects(copyStorage(from, to), /already has saved hosts/);
    await to.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
