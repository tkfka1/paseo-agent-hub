import { test } from "node:test";
import assert from "node:assert/strict";
import { exportBackup, importBackup } from "../server/backup.ts";
import { memoryStorage } from "./helpers.ts";

test("backup round-trip skips the login token", async () => {
  const source = memoryStorage();
  await source.set("hosts", [{ id: "h1" }]);
  await source.set("boards", { groups: [{ id: "g1", name: "a", color: "blue" }], assign: {}, notes: { "h1:a1": "memo" } });
  await source.set("token", "do-not-export");
  const backup = await exportBackup(source);
  assert.deepEqual(Object.keys(backup.data).sort(), ["boards", "hosts"]);
  assert.ok(!JSON.stringify(backup).includes("do-not-export"));

  const target = memoryStorage();
  assert.deepEqual(await importBackup(target, JSON.parse(JSON.stringify(backup))), ["hosts", "boards"]);
  assert.deepEqual(await target.get("boards"), await source.get("boards"));
});

test("restore rejects files that are not backups", async () => {
  const target = memoryStorage();
  await assert.rejects(importBackup(target, { hello: 1 }), /백업 파일이 아닙니다/);
  await assert.rejects(importBackup(target, { format: "paseo-agent-hub-backup", version: 1, data: { hosts: "x" } }), /hosts/);
  assert.equal(target.data.size, 0);
});

test("encrypted backup runs to a directory, prunes old files, and restores", async () => {
  const { mkdtemp, readdir, readFile, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Sealer } = await import("../server/storage.ts");
  const { runBackup, parseBackup } = await import("../server/backup.ts");
  const dir = await mkdtemp(join(tmpdir(), "hub-bk-"));
  try {
    for (const d of ["2020-01-01", "2020-01-02", "2020-01-03"]) await writeFile(join(dir, `agent-hub-${d}.json.enc`), "x");
    await writeFile(join(dir, "keep-me.txt"), "other");
    const source = memoryStorage();
    await source.set("hosts", [{ id: "h1", connection: "tcp://secret@x:1" }]);
    const sealer = new Sealer("k");
    const result = await runBackup(source, sealer, { dir, s3: null }, 2);
    assert.match(result.name, /\.json\.enc$/);
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, ["agent-hub-2020-01-03.json.enc", result.name, "keep-me.txt"].sort());
    const text = await readFile(join(dir, result.name), "utf8");
    assert.ok(!text.includes("secret@"));
    const target = memoryStorage();
    await importBackup(target, parseBackup(text, sealer));
    assert.deepEqual(await target.get("hosts"), [{ id: "h1", connection: "tcp://secret@x:1" }]);
    assert.throws(() => parseBackup(text, new Sealer("wrong")), /백업을 열 수 없습니다/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
