import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
