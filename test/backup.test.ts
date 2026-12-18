import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fsPromises } from "node:fs";
import { exportBackup, importBackup } from "../server/backup.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";
import { faultyStorage } from "./faultStorage.ts";

const validBackup = (data: Record<string, unknown>) => ({
  format: "paseo-agent-hub-backup",
  version: 1,
  createdAt: "2026-12-17T00:00:00.000Z",
  data,
});

test("backup round-trip skips the login token", async () => {
  const source = memoryStorage();
  await source.set("hosts", [{ id: "h1", connection: "tcp://host:1" }]);
  await source.set("boards", { groups: [{ id: "g1", name: "a", color: "blue" }], assign: {}, notes: { "h1:a1": "memo" } });
  await source.set("token", "do-not-export");
  const backup = await exportBackup(source);
  assert.deepEqual(Object.keys(backup.data).sort(), ["boards", "hosts"]);
  assert.ok(!JSON.stringify(backup).includes("do-not-export"));

  const target = memoryStorage();
  assert.deepEqual(await importBackup(target, JSON.parse(JSON.stringify(backup))), ["hosts", "boards"]);
  assert.deepEqual(await target.get("boards"), await source.get("boards"));
});

test("backup includes auto-approve rules and log when present", async () => {
  const source = memoryStorage();
  const rule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-17T00:00:00.000Z" };
  const log = { at: "2026-12-17T00:00:00.000Z", ruleId: "r1", hostId: "h1", agentId: "a1", agentTitle: null, tool: "Read", summary: "/tmp/a" };
  await source.set("autoApprove", [rule]);
  await source.set("autoApproveLog", [log]);
  const backup = await exportBackup(source);
  assert.deepEqual(Object.keys(backup.data).sort(), ["autoApprove", "autoApproveLog"]);
  const target = memoryStorage();
  assert.deepEqual(await importBackup(target, backup), ["autoApprove", "autoApproveLog"]);
  assert.deepEqual(await target.get("autoApproveLog"), [log]);
});

test("restore rejects files that are not backups", async () => {
  const target = memoryStorage();
  await assert.rejects(importBackup(target, { hello: 1 }), /백업 파일이 아닙니다/);
  await assert.rejects(importBackup(target, validBackup({ hosts: "x" })), /hosts/);
  await assert.rejects(importBackup(target, validBackup({ hosts: {} })), /hosts/);
  await assert.rejects(importBackup(target, validBackup({ boards: [] })), /boards/);
  await assert.rejects(importBackup(target, validBackup({ boards: null })), /null/);
  await assert.rejects(importBackup(target, validBackup({ trusted: [] })), /알 수 없는 백업 키/);
  await assert.rejects(importBackup(target, validBackup({ autoApprove: [{ id: "r1" }] })), /autoApprove/);
  await assert.rejects(importBackup(target, validBackup({ autoApprove: [null] })), /autoApprove/);
  await assert.rejects(
    importBackup(target, validBackup({ autoApprove: [{ id: "r1", enabled: true, scope: { type: "other" }, tool: "Read", createdAt: "x" }] })),
    /autoApprove/,
  );
  await assert.rejects(importBackup(target, validBackup({ autoApproveLog: [{}] })), /autoApproveLog/);
  await assert.rejects(importBackup(target, validBackup({ "automation-sent": { key: 1 } })), /automation-sent/);
  await assert.rejects(importBackup(target, { format: "paseo-agent-hub-backup", version: 1, data: {} }), /생성 시각/);
  assert.equal(target.data.size, 0);
});

test("legacy structurally-valid auto-approve rules restore and export/import round-trip", async () => {
  const legacyRules = [
    { id: "r1", enabled: true, scope: { type: "all" }, tool: "Bash", commandPrefix: 'grep -E "^foo"', createdAt: "2026-12-17T00:00:00.000Z" },
    { id: "r2", enabled: true, scope: { type: "all" }, tool: "Bash", commandPrefix: "ls ../foo", createdAt: "2026-12-17T00:00:00.000Z" },
    { id: "r3", enabled: true, scope: { type: "all" }, tool: "sh", createdAt: "2026-12-17T00:00:00.000Z" },
    { id: "r4", enabled: true, scope: { type: "all" }, tool: "Read", commandPrefix: "cat", createdAt: "2026-12-17T00:00:00.000Z" },
    { id: "r5", enabled: true, scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test", createdAt: "2026-12-17T00:00:00.000Z" },
  ];
  const source = memoryStorage();
  await source.set("autoApprove", legacyRules);
  await source.set("automation-sent", { "claude|me|Session": "2026-12-17T10" });
  const backup = await exportBackup(source);
  assert.ok(backup.data.autoApprove && backup.data["automation-sent"]);

  const target = memoryStorage();
  const written = await importBackup(target, JSON.parse(JSON.stringify(backup)));
  assert.deepEqual(written, ["autoApprove", "automation-sent"]);
  assert.deepEqual(await target.get("autoApprove"), legacyRules, "raw legacy records are preserved for load-time migration");

  // A hub that exports legacy stored rules must be able to import its own backup.
  const reexported = await exportBackup(target);
  const fresh = memoryStorage();
  assert.deepEqual(await importBackup(fresh, JSON.parse(JSON.stringify(reexported))), ["autoApprove", "automation-sent"]);
  assert.deepEqual(await fresh.get("autoApprove"), legacyRules);
});

test("restore validates every key before writing any of them", async () => {
  const target = memoryStorage();
  await target.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  await assert.rejects(
    importBackup(
      target,
      validBackup({
        hosts: [{ id: "new", connection: "tcp://new:1" }],
        settings: { notify: "broken" },
      }),
    ),
    /settings/,
  );
  assert.deepEqual(await target.get("hosts"), [{ id: "old", connection: "tcp://old:1" }], "no key was written before validation finished");
});

test("restore rolls back earlier keys when a later write fails", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  const target = faultyStorage(inner, { set: (key) => key === "settings" });
  await assert.rejects(
    importBackup(
      target,
      validBackup({
        hosts: [{ id: "new", connection: "tcp://new:1" }],
        boards: { groups: [{ id: "g1" }] },
        settings: { notify: { permission: false } },
      }),
    ),
    /injected set failure for settings/,
  );
  assert.deepEqual(await inner.get("hosts"), [{ id: "old", connection: "tcp://old:1" }], "existing key restored");
  assert.equal(await inner.get("boards"), undefined, "new key removed by rollback");
  assert.equal(await inner.get("settings"), undefined);
});

test("restore rolls back a key whose write committed but then reported a durability failure", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  await inner.set("settings", { notify: { permission: true } });
  const target: Storage = {
    kind: "committed-faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      await inner.set(key, value);
      if (key === "settings") throw Object.assign(new Error("directory sync failed for settings"), { committed: true });
    },
  };
  await assert.rejects(
    importBackup(
      target,
      validBackup({
        hosts: [{ id: "new", connection: "tcp://new:1" }],
        boards: { groups: [{ id: "g1" }] },
        settings: { notify: { permission: false } },
      }),
    ),
    /directory sync failed for settings/,
  );
  assert.deepEqual(await inner.get("hosts"), [{ id: "old", connection: "tcp://old:1" }], "earlier host key rolled back");
  assert.equal(await inner.get("boards"), undefined, "new boards key removed by rollback");
  assert.deepEqual(await inner.get("settings"), { notify: { permission: true } }, "committed failing key is rolled back too");
});

test("restore reports a rollback failure instead of hiding it", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  const target = faultyStorage(inner, {
    set: (key) => key === "settings",
    delete: (key) => key === "boards",
  });
  await assert.rejects(
    importBackup(
      target,
      validBackup({
        hosts: [{ id: "new", connection: "tcp://new:1" }],
        boards: { groups: [{ id: "g1" }] },
        settings: { notify: { permission: false } },
      }),
    ),
    (error: Error) => /되돌리지 못했습니다/.test(error.message) && /boards/.test(error.message),
  );
});

test("concurrent backup runs serialize and leave no temp files", async () => {
  const { mkdtemp, readdir, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Sealer } = await import("../server/storage.ts");
  const { runBackup, parseBackup } = await import("../server/backup.ts");
  const dir = await mkdtemp(join(tmpdir(), "hub-bk-concurrent-"));
  try {
    const source = memoryStorage();
    await source.set("hosts", [{ id: "h1", connection: "tcp://host:1" }]);
    const sealer = new Sealer("k");
    const results = await Promise.all([
      runBackup(source, sealer, { dir, s3: null }, 2),
      runBackup(source, sealer, { dir, s3: null }, 2),
    ]);
    const files = await readdir(dir);
    assert.deepEqual(files.filter((f) => f.endsWith(".tmp")), []);
    assert.equal(files.length, 1, "same-day backups share the final file without temp leftovers");
    assert.equal(results[0].name, results[1].name);
    const target = memoryStorage();
    await importBackup(target, parseBackup(await readFile(join(dir, files[0]), "utf8"), sealer));
    assert.deepEqual(await target.get("hosts"), [{ id: "h1", connection: "tcp://host:1" }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("directory backup reports a post-rename directory sync failure as a warning while keeping the file", async () => {
  const { mkdtemp, readdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Sealer } = await import("../server/storage.ts");
  const { runBackup } = await import("../server/backup.ts");
  const dir = await mkdtemp(join(tmpdir(), "hub-bk-sync-"));
  const originalOpen = fsPromises.open;
  fsPromises.open = (async (file: Parameters<typeof fsPromises.open>[0], flags?: Parameters<typeof fsPromises.open>[1], mode?: Parameters<typeof fsPromises.open>[2]) => {
    if (String(file) === dir && flags === "r") throw Object.assign(new Error("injected directory sync failure"), { code: "EIO" });
    return originalOpen(file, flags, mode);
  }) as typeof fsPromises.open;
  try {
    const source = memoryStorage();
    await source.set("hosts", [{ id: "h1", connection: "tcp://host:1" }]);
    const result = await runBackup(source, new Sealer(null), { dir, s3: null }, 3);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /directory sync failed/);
    const files = await readdir(dir);
    assert.ok(files.includes(result.name), "the backup file is still present in the target directory");
    assert.deepEqual(files.filter((file) => file.endsWith(".tmp")), []);
  } finally {
    fsPromises.open = originalOpen;
    await rm(dir, { recursive: true, force: true });
  }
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
