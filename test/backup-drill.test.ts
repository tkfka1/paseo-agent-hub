import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportBackup, importBackup, parseBackup, runBackup } from "../server/backup.ts";
import { openStorage, Sealer, type Storage } from "../server/storage.ts";

const sample = async (storage: Storage) => {
  await storage.set("hosts", [{ id: "h1", label: "home", connection: "tcp://secret@host:1" }]);
  await storage.set("boards", { groups: [{ id: "g1" }], assign: {}, notes: {} });
  await storage.set("settings", { theme: "dark", textSize: "medium" });
  await storage.set("records-wiki", [{ id: "w1", title: "문서", body: "본문 [[링크]]" }]);
  await storage.set("records-wiki-history", { w1: ["v1", "v2"] });
  await storage.set("automation", { schedules: [{ id: "s1" }], snippets: [], timeZone: "Asia/Seoul" });
  await storage.set("token", "must-not-be-backed-up");
};

test("restore drill: an encrypted backup restores into a fresh database and re-exports the same data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-drill-"));
  const sealer = new Sealer("drill-key");
  const source = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "source"), encryptionKey: "drill-key", log: () => {} });
  let target: Storage | null = null;
  try {
    await sample(source);
    const backupDir = join(dir, "backups");
    const result = await runBackup(source, sealer, { dir: backupDir, s3: null }, 3);
    const backupText = await readFile(join(backupDir, result.name), "utf8");
    assert.ok(!backupText.includes("secret@"), "daemon passwords are not written in plain text");

    target = await openStorage({
      databaseUrl: `sqlite://${join(dir, "restored.db")}`,
      oracle: null,
      dataDir: join(dir, "unused"),
      encryptionKey: "drill-key",
      log: () => {},
    });
    const parsed = parseBackup(backupText, sealer);
    const written = await importBackup(target, parsed);
    assert.ok(written.includes("hosts") && written.includes("records-wiki"));
    assert.equal(await target.get("token"), undefined, "the login token is never restored from a backup");

    const before = await exportBackup(source);
    const after = await exportBackup(target);
    assert.deepEqual(after.data, before.data, "a fresh restore equals the source for every backed-up key");
    assert.deepEqual(await target.get("hosts"), await source.get("hosts"));
  } finally {
    await source.close();
    await target?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore drill refuses truncated or wrong-key backups before touching the target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-drill-bad-"));
  const sealer = new Sealer("right-key");
  const source = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "source"), encryptionKey: "right-key", log: () => {} });
  const target = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "target"), encryptionKey: "right-key", log: () => {} });
  try {
    await source.set("hosts", [{ id: "h1" }]);
    const backup = JSON.stringify(await exportBackup(source), null, 2);
    const sealed = sealer.seal(backup);
    const backupDir = join(dir, "backups");
    await runBackup(source, sealer, { dir: backupDir, s3: null }, 1);
    const name = (await readdir(backupDir)).find((f) => f.endsWith(".enc"))!;
    const text = await readFile(join(backupDir, name), "utf8");

    assert.throws(() => parseBackup(text.slice(0, Math.floor(text.length / 2)), sealer), /백업을 열 수 없습니다/, "truncated backup");
    assert.throws(() => parseBackup(text, new Sealer("wrong-key")), /백업을 열 수 없습니다/, "wrong key");
    assert.throws(() => parseBackup(sealed.replace(/.$/, (c) => (c === "A" ? "B" : "A")), sealer), /백업을 열 수 없습니다/, "tampered ciphertext fails authentication");

    await assert.rejects(importBackup(target, { format: "paseo-agent-hub-backup", version: 1, data: { hosts: "not-an-array", boards: { groups: [] } } }), /hosts/);
    assert.deepEqual((await exportBackup(target)).data, {}, "validation rejected the whole file before any write");
  } finally {
    await source.close();
    await target.close();
    await rm(dir, { recursive: true, force: true });
  }
});
