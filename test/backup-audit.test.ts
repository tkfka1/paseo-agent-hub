import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuditLog } from "../server/audit.ts";
import { TokenAuth } from "../server/auth.ts";
import type { Storage } from "../server/storage.ts";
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
        reloadStore: noop,
        held: { load: () => ({}) },
        turns: { load: () => ({}) },
        emit: () => {},
        hosts: () => [],
      },
      boards: { load: noop },
      records: { reload: noop },
      thumbs: { load: noop },
      settings: { reload: noop },
      notifier: { reload: noop, beginRestore: noop },
      autoApprover: {
        beginRestore: noop,
        reload: async () => {
          if (failReload) throw new Error("reload failed after import committed");
        },
      },
      automation: { reload: noop, beginRestore: noop },
      controller: { reload: noop, beginRestore: noop },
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
      assert.deepEqual(await storage.get("hosts"), [{ id: "restored", connection: "tcp://restored:1" }], "failed reload rolls the import back to the pre-restore state");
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

test("malformed restore body does not leak the raw input into the response or audit log", async () => {
  const { backupRoutes } = await import("../server/routes/backup.ts");
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  const token = "s".repeat(24);
  const { auth } = await TokenAuth.create({ token, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    await backupRoutes(app, { storage, audit, auth } as never);
    const secret = "supersecretpassword";
    const res = await app.inject({
      method: "POST",
      url: "/api/backup/restore",
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      payload: secret,
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.includes(secret), false, "response does not echo the raw input");
    assert.match(res.body, /백업을 열 수 없습니다/);
    const entry = audit.list().find((item) => item.action === "backup.restore_failed")!;
    assert.ok(entry);
    assert.equal(JSON.stringify(entry).includes(secret), false, "audit entry does not echo the raw input");
    assert.equal(String(entry.detail?.error).includes("Unexpected token"), false);
    await audit.flush();
    assert.equal(JSON.stringify(storage.data.get("auditLog")).includes(secret), false);
  } finally {
    await app.close();
  }
});

test("malformed restore validation errors do not leak unknown or map keys into response or audit", async () => {
  const { backupRoutes } = await import("../server/routes/backup.ts");
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  const token = "v".repeat(24);
  const { auth } = await TokenAuth.create({ token, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    await backupRoutes(app, { storage, audit, auth } as never);
    const secret = "supersecretpassword";
    const payloads = [
      { format: "paseo-agent-hub-backup", version: 1, createdAt: "x", data: { [secret]: 1 } },
      { format: "paseo-agent-hub-backup", version: 1, createdAt: "x", data: { held: { [secret]: "notarray" } } },
    ];
    for (const [index, payload] of payloads.entries()) {
      const res = await app.inject({
        method: "POST",
        url: "/api/backup/restore",
        headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
        payload: JSON.stringify(payload),
      });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.includes(secret), false, "response does not echo the untrusted key");
      if (index === 0) assert.match(res.body, /알 수 없는 백업 키/);
      if (index === 1) assert.match(res.body, /\[key\]/);
      const entry = audit.list().find((item) => item.action === "backup.restore_failed")!;
      assert.ok(entry);
      assert.equal(JSON.stringify(entry).includes(secret), false, "audit entry does not echo the untrusted key");
    }
    await audit.flush();
    assert.equal(JSON.stringify(storage.data.get("auditLog")).includes(secret), false);
  } finally {
    await app.close();
  }
});

test("restore rollback failure audit records structured possibly modified keys", async () => {
  const { backupRoutes } = await import("../server/routes/backup.ts");
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  const attempts = new Map<string, number>();
  const storage: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      if (key === "boards") throw Object.assign(new Error(`ENOSPC writing boards ${"x".repeat(400)}`), { code: "ENOSPC" });
      if (key === "hosts" && attempt >= 2) throw new Error("ENOSPC writing hosts during rollback");
      await inner.set(key, value);
    },
  };
  const audit = new AuditLog(storage);
  await audit.load();
  const token = "r".repeat(24);
  const { auth } = await TokenAuth.create({ token, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const noop = async () => {};
  const ctx = {
    storage,
    audit,
    auth,
    manager: {
      stop: noop,
      start: noop,
      reloadStore: noop,
      held: { load: () => ({}) },
      turns: { load: () => ({}) },
      emit: () => {},
      hosts: () => [],
    },
    boards: { load: noop },
    records: { reload: noop },
    thumbs: { load: noop },
    settings: { reload: noop },
    notifier: { reload: noop, beginRestore: noop },
    autoApprover: { beginRestore: noop, reload: noop },
    automation: { reload: noop, beginRestore: noop },
    controller: { reload: noop, beginRestore: noop },
    publishBoards: () => {},
  } as never;
  const app = Fastify();
  try {
    await backupRoutes(app, ctx);
    const payload = JSON.stringify({
      format: "paseo-agent-hub-backup",
      version: 1,
      createdAt: "2026-12-18T00:00:00.000Z",
      data: {
        hosts: [{ id: "new", connection: "tcp://new:1" }],
        boards: { groups: [{ id: "g1" }] },
      },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/backup/restore",
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      payload,
    });
    assert.equal(res.statusCode, 500);
    const entry = audit.list().find((item) => item.action === "backup.restore_failed")!;
    assert.ok(entry);
    assert.deepEqual(entry.detail?.keys, ["hosts"], "rollback-failure keys are structured even when import did not return written");
    assert.equal(entry.detail?.rollbackFailed, true);
    assert.equal(entry.detail?.code, "restore_rollback_failed");
    const failures = entry.detail?.rollbackFailures as Array<{ key: string; error: string }>;
    assert.equal(failures?.[0]?.key, "hosts");
    assert.match(failures?.[0]?.error ?? "", /ENOSPC writing hosts during rollback/);
    assert.match(String(entry.detail?.error), /되돌리지 못했습니다/);
    assert.deepEqual(await inner.get("hosts"), [{ id: "new", connection: "tcp://new:1" }]);
  } finally {
    await app.close();
  }
});

test("reload-triggered rollback failure returns and audits structured restore_rollback_failed", async () => {
  const { backupRoutes } = await import("../server/routes/backup.ts");
  const inner = memoryStorage();
  await inner.set("hosts", [{ id: "old", connection: "tcp://old:1" }]);
  let hostSets = 0;
  const storage: Storage = {
    kind: "faulty",
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
    set: async (key, value) => {
      if (key === "hosts") {
        hostSets += 1;
        if (hostSets === 2) throw Object.assign(new Error("ENOSPC writing hosts during rollback"), { code: "ENOSPC" });
      }
      await inner.set(key, value);
    },
  };
  const audit = new AuditLog(storage);
  await audit.load();
  const token = "u".repeat(24);
  const { auth } = await TokenAuth.create({ token, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const noop = async () => {};
  const reloadError = Object.assign(new Error("reload failed after import committed"), {
    statusCode: 503,
    code: "reload_unavailable",
  });
  const ctx = {
    storage,
    audit,
    auth,
    manager: {
      stop: noop,
      start: noop,
      reloadStore: noop,
      held: { load: () => ({}) },
      turns: { load: () => ({}) },
      emit: () => {},
      hosts: () => [],
    },
    boards: { load: noop },
    records: { reload: noop },
    thumbs: { load: noop },
    settings: { reload: noop },
    notifier: { reload: noop, beginRestore: noop },
    autoApprover: {
      beginRestore: noop,
      reload: async () => {
        throw reloadError;
      },
    },
    automation: { reload: noop, beginRestore: noop },
    controller: { reload: noop, beginRestore: noop },
    publishBoards: () => {},
  } as never;
  const app = Fastify();
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; detail?: unknown }, _request, reply) => {
    const status = error.statusCode ?? 500;
    void reply.code(status).send({ error: error.message ?? String(error), code: error.code ?? null, detail: error.detail ?? null });
  });
  try {
    await backupRoutes(app, ctx);
    const payload = JSON.stringify({
      format: "paseo-agent-hub-backup",
      version: 1,
      createdAt: "2026-12-18T00:00:00.000Z",
      data: { hosts: [{ id: "new", connection: "tcp://new:1" }] },
    });
    const res = await app.inject({
      method: "POST",
      url: "/api/backup/restore",
      headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
      payload,
    });
    assert.equal(res.statusCode, 503);
    const body = res.json() as {
      error: string;
      code: string;
      detail: {
        rollbackFailed?: boolean;
        failedKeys?: string[];
        rollbackFailures?: Array<{ key: string; error: string }>;
        originalCode?: string;
        originalStatusCode?: number;
      };
    };
    assert.equal(body.code, "restore_rollback_failed");
    assert.match(body.error, /reload failed after import committed/);
    assert.match(body.error, /ENOSPC writing hosts during rollback/);
    assert.equal(body.detail.rollbackFailed, true);
    assert.deepEqual(body.detail.failedKeys, ["hosts"]);
    assert.equal(body.detail.rollbackFailures?.[0]?.key, "hosts");
    assert.match(body.detail.rollbackFailures?.[0]?.error ?? "", /ENOSPC writing hosts during rollback/);
    assert.equal(body.detail.originalCode, "reload_unavailable");
    assert.equal(body.detail.originalStatusCode, 503);

    const entry = audit.list().find((item) => item.action === "backup.restore_failed")!;
    assert.ok(entry);
    assert.equal(entry.detail?.code, "restore_rollback_failed");
    assert.equal(entry.detail?.rollbackFailed, true);
    assert.deepEqual(entry.detail?.keys, ["hosts"]);
    assert.deepEqual(entry.detail?.failedKeys, ["hosts"]);
    const failures = entry.detail?.rollbackFailures as Array<{ key: string; error: string }>;
    assert.equal(failures?.[0]?.key, "hosts");
    assert.match(failures?.[0]?.error ?? "", /ENOSPC writing hosts during rollback/);
    assert.match(String(entry.detail?.error), /되돌리지 못했습니다/);
    assert.match(String(entry.detail?.error), /reload failed after import committed/);
    assert.deepEqual(await inner.get("hosts"), [{ id: "new", connection: "tcp://new:1" }]);
  } finally {
    await app.close();
  }
});
