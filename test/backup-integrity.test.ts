import { test } from "node:test";
import assert from "node:assert/strict";
import { checksumOf, exportBackup, importBackup } from "../server/backup.ts";
import { faultyStorage } from "./faultStorage.ts";
import { memoryStorage } from "./helpers.ts";

test("new backups carry a checksum; tampering or corruption is rejected before any write", async () => {
  const source = memoryStorage();
  await source.set("hosts", [{ id: "h1" }]);
  await source.set("settings", { theme: "dark" });
  const backup = await exportBackup(source);
  assert.equal(backup.checksum, checksumOf(backup.data));
  assert.equal(backup.checksum, checksumOf({ settings: { theme: "dark" }, hosts: [{ id: "h1" }] }), "checksum ignores key order");

  const tampered = JSON.parse(JSON.stringify(backup));
  tampered.data.hosts.push({ id: "evil" });
  const target = memoryStorage();
  await assert.rejects(importBackup(target, tampered), (error: Error & { code?: string }) => {
    assert.equal(error.code, "backup_corrupt");
    return true;
  });
  assert.equal(target.data.size, 0, "nothing is written for a corrupt backup");

  const badChecksum = { ...backup, checksum: "0".repeat(64) };
  await assert.rejects(importBackup(target, badChecksum), /손상/);
  assert.equal(target.data.size, 0);
});

test("older backups without a checksum still restore", async () => {
  const target = memoryStorage();
  const old = {
    format: "paseo-agent-hub-backup",
    version: 1,
    createdAt: "2025-01-01T00:00:00Z",
    data: { hosts: [{ id: "h1", connection: "ws://localhost:1" }] },
  };
  assert.deepEqual(await importBackup(target, old), ["hosts"]);
  assert.deepEqual(await target.get("hosts"), [{ id: "h1", connection: "ws://localhost:1" }]);
});

test("a restore that fails midway puts back keys that were already overwritten", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old-host", connection: "ws://old:1" }]);
  await inner.set("boards", { groups: [{ id: "old-group" }], assign: {} });
  const target = faultyStorage(inner, { set: (key) => key === "boards" });
  const backup = {
    format: "paseo-agent-hub-backup",
    version: 1,
    createdAt: "2026-01-01T00:00:00Z",
    data: {
      hosts: [{ id: "new-host", connection: "ws://new:1" }],
      boards: { groups: [{ id: "new-group" }], assign: {} },
    },
  };
  await assert.rejects(importBackup(target, backup), /injected set failure/);
  assert.deepEqual(await inner.get("hosts"), [{ id: "old-host", connection: "ws://old:1" }], "the overwritten key is rolled back to its previous value");
  assert.deepEqual(await inner.get("boards"), { groups: [{ id: "old-group" }], assign: {} }, "the failed key keeps its old value");
});

test("restore computes the rollback snapshot before writing anything", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "ws://old:1" }]);
  const target = faultyStorage(inner, { get: (key) => key === "hosts" });
  const backup = {
    format: "paseo-agent-hub-backup",
    version: 1,
    createdAt: "2026-01-01T00:00:00Z",
    data: { hosts: [{ id: "new", connection: "ws://new:1" }] },
  };
  await assert.rejects(importBackup(target, backup), /injected get failure/);
  assert.deepEqual(await inner.get("hosts"), [{ id: "old", connection: "ws://old:1" }], "a failed preflight leaves data untouched");
});
