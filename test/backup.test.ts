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
