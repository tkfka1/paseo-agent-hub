import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../server/audit.ts";
import { TokenAuth } from "../server/auth.ts";
import { memoryStorage } from "./helpers.ts";

test("backup routes audit manual runs, failures, restore failures and post-import reload failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-audit-backup-"));
  const backupDir = join(dir, "backups");
  const previousDir = process.env.HUB_BACKUP_DIR;
  const previousKeep = process.env.HUB_BACKUP_KEEP;
  process.env.HUB_BACKUP_DIR = backupDir;
  process.env.HUB_BACKUP_KEEP = "2";
  try {
    const { config } = await import("../server/config.ts");
    const { backupRoutes } = await import("../server/routes/backup.ts");
    assert.equal(config.backupDir, backupDir);

    const storage = memoryStorage();
    await storage.set("hosts", [{ id: "h1", connection: "tcp://host:1" }]);
    const audit = new AuditLog(storage);
    await audit.load();
    const token = "t".repeat(24);
    const { auth } = await TokenAuth.create({ token, dataDir: "/tmp", sessionDays: 7, storage });
    await auth.loadAccount(storage);

    let failReload = false;
    const noop = async () => {};
    const ctx = {
      storage,
      audit,
      auth,
      manager: {
        stop: noop,
        start: noop,
        held: { load: () => ({}) },
        turns: { load: () => ({}) },
        emit: () => {},
        hosts: () => [],
      },
      boards: { load: noop },
      records: { reload: noop },
      thumbs: { load: noop },
      settings: { reload: noop },
      notifier: { reload: noop },
      autoApprover: {
        reload: async () => {
          if (failReload) throw new Error("reload failed after import committed");
        },
      },
      automation: { reload: noop },
      controller: { reload: noop },
      publishBoards: () => {},
    } as never;
    const app = Fastify();
    const authHeaders = { authorization: `Bearer ${token}` };
    try {
      await backupRoutes(app, ctx);
      const ok = await app.inject({ method: "POST", url: "/api/backup/run", headers: authHeaders });
      assert.equal(ok.statusCode, 200);
      const runEntry = audit.list().find((entry) => entry.action === "backup.run")!;
      assert.equal(runEntry.actor, "token");
      assert.equal(runEntry.detail?.trigger, "manual");
      assert.deepEqual(runEntry.detail?.targets, ["dir"]);

      // Make the target unusable to exercise the failure audit path.
      await rm(backupDir, { recursive: true, force: true });
      await writeFile(backupDir, "not a directory");
      const failed = await app.inject({ method: "POST", url: "/api/backup/run", headers: authHeaders });
      assert.ok(failed.statusCode >= 400);
      const failedEntry = audit.list().find((entry) => entry.action === "backup.run_failed")!;
      assert.equal(failedEntry.detail?.trigger, "manual");
      assert.equal(typeof failedEntry.detail?.error, "string");

      const badRestore = await app.inject({
        method: "POST",
        url: "/api/backup/restore",
        headers: { ...authHeaders, "content-type": "text/plain" },
        payload: "not a backup",
      });
      assert.equal(badRestore.statusCode, 400);
      const badRestoreEntry = audit.list().find((entry) => entry.action === "backup.restore_failed")!;
      assert.equal(badRestoreEntry.detail?.keys, undefined);

      const valid = JSON.stringify({
        format: "paseo-agent-hub-backup",
        version: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        data: { hosts: [{ id: "restored", connection: "tcp://restored:1" }] },
      });
      const restored = await app.inject({
        method: "POST",
        url: "/api/backup/restore",
        headers: { ...authHeaders, "content-type": "text/plain" },
        payload: valid,
      });
      assert.equal(restored.statusCode, 200);
      assert.deepEqual(restored.json().restored, ["hosts"]);
      const restoreEntry = audit.list().find((entry) => entry.action === "backup.restore")!;
      assert.deepEqual(restoreEntry.detail, { ok: true, keys: ["hosts"], createdAt: "2026-12-17T00:00:00.000Z", checksum: null });
      assert.deepEqual(await storage.get("hosts"), [{ id: "restored", connection: "tcp://restored:1" }]);

      const tampered = JSON.stringify({
        format: "paseo-agent-hub-backup",
        version: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        checksum: "0".repeat(64),
        data: { hosts: [{ id: "tampered", connection: "tcp://tampered:1" }] },
      });
      const corruptRestore = await app.inject({
        method: "POST",
        url: "/api/backup/restore",
        headers: { ...authHeaders, "content-type": "text/plain" },
        payload: tampered,
      });
      assert.equal(corruptRestore.statusCode, 400);
      const corruptEntry = audit.list().find((entry) => entry.action === "backup.restore_failed" && entry.detail?.code === "backup_corrupt")!;
      assert.equal(corruptEntry.detail?.keys, undefined);
      assert.match(String(corruptEntry.detail?.error), /손상/);
      assert.deepEqual(await storage.get("hosts"), [{ id: "restored", connection: "tcp://restored:1" }], "corrupt restore leaves stored data untouched");

      failReload = true;
      const reloadFailed = await app.inject({
        method: "POST",
        url: "/api/backup/restore",
        headers: { ...authHeaders, "content-type": "text/plain" },
        payload: JSON.stringify({
          format: "paseo-agent-hub-backup",
          version: 1,
          createdAt: "2026-12-18T00:00:00.000Z",
          data: { hosts: [{ id: "committed-before-reload-failure", connection: "tcp://next:1" }] },
        }),
      });
      assert.equal(reloadFailed.statusCode, 500);
      const reloadEntry = audit.list().find((entry) => entry.action === "backup.restore_failed" && Array.isArray(entry.detail?.keys))!;
      assert.deepEqual(reloadEntry.detail?.keys, ["hosts"]);
      assert.match(String(reloadEntry.detail?.error), /reload failed after import committed/);
      assert.deepEqual(await storage.get("hosts"), [{ id: "committed-before-reload-failure", connection: "tcp://next:1" }], "import stayed committed and is still audited");
      await audit.flush();
    } finally {
      await app.close();
    }
  } finally {
    if (previousDir === undefined) delete process.env.HUB_BACKUP_DIR;
    else process.env.HUB_BACKUP_DIR = previousDir;
    if (previousKeep === undefined) delete process.env.HUB_BACKUP_KEEP;
    else process.env.HUB_BACKUP_KEEP = previousKeep;
    await rm(dir, { recursive: true, force: true });
  }
});
