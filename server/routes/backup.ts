import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { config } from "../config.js";
import { exportBackup, parseBackup, runBackup, scheduleBackups, type Backup } from "../backup.js";
import { formatError } from "../autoapprove.js";
import { RestoreGate, restoreBackup } from "../restore.js";
import { Sealer } from "../storage.js";
import { actorOf, recordAudit } from "../audit.js";

/** Routes: backup. */
export async function backupRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const { storage, audit, auth } = ctx;
  const gate = ctx.gate ?? new RestoreGate();
  app.get("/api/backup", async (_request, reply) => {
    reply.header("content-disposition", `attachment; filename="agent-hub-${new Date().toISOString().slice(0, 10)}.json"`);
    reply.header("cache-control", "no-store");
    return gate.run(() => exportBackup(storage));
  });
  const sealer = new Sealer(config.encryptionKey);
  const backupTargets = { dir: config.backupDir, s3: config.backupS3 };
  let lastBackup: { at: string; ok: boolean; name?: string; warnings?: string[]; error?: string } | null = null;
  const backupNow = async (run: { trigger: "manual" | "scheduled"; actor: string; ip?: string }) => {
    try {
      const result = await gate.run(() => runBackup(storage, sealer, backupTargets, config.backupKeep));
      if (result.warnings.length) app.log.warn({ warnings: result.warnings }, "backup completed with warnings");
      lastBackup = { at: new Date().toISOString(), ok: true, name: result.name, ...(result.warnings.length ? { warnings: result.warnings } : {}) };
      recordAudit(audit, {
        action: "backup.run",
        actor: run.actor,
        ...(run.ip ? { ip: run.ip } : {}),
        detail: { trigger: run.trigger, name: result.name, targets: result.targets },
      });
      return result;
    } catch (error) {
      const message = formatError(error);
      lastBackup = { at: new Date().toISOString(), ok: false, error: message };
      recordAudit(audit, {
        action: "backup.run_failed",
        actor: run.actor,
        ...(run.ip ? { ip: run.ip } : {}),
        detail: { trigger: run.trigger, error: message },
      });
      throw error;
    }
  };
  app.get("/api/backup/status", async () => ({
    scheduled: Boolean(backupTargets.dir || backupTargets.s3),
    targets: [backupTargets.dir ? "dir" : null, backupTargets.s3 ? "s3" : null].filter(Boolean),
    encrypted: Boolean(config.encryptionKey),
    last: lastBackup,
  }));
  app.post("/api/backup/run", async (request) => {
    if (!backupTargets.dir && !backupTargets.s3) throw Object.assign(new Error("자동 백업 대상이 없습니다."), { statusCode: 400 });
    const result = await backupNow({ trigger: "manual", actor: actorOf(request, auth), ip: request.ip });
    return result;
  });
  app.addContentTypeParser("text/plain", { parseAs: "string", bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.post("/api/backup/restore", { bodyLimit: 20 * 1024 * 1024 }, async (request) => {
    const actor = actorOf(request, auth);
    let backup: Backup | undefined;
    let written: string[] | undefined;
    try {
      backup = parseBackup(request.body, sealer);
      written = await restoreBackup(ctx, backup);
      recordAudit(audit, {
        action: "backup.restore",
        actor,
        ip: request.ip,
        detail: { ok: true, keys: written, createdAt: backup.createdAt, checksum: backup.checksum ?? null },
      });
      return { ok: true, restored: written };
    } catch (error) {
      // restoreBackup attaches keys that were imported before a later reload failure, or keys
      // that may remain modified when rollback itself failed.
      const field = (name: string, source: unknown = error): unknown => {
        try {
          return source && typeof source === "object" ? (source as Record<string, unknown>)[name] : undefined;
        } catch {
          return undefined;
        }
      };
      const keysOf = (value: unknown): string[] | undefined =>
        Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : undefined;
      const failuresOf = (value: unknown): Array<{ key: string; error: string }> | undefined => {
        if (!Array.isArray(value)) return undefined;
        const failures: Array<{ key: string; error: string }> = [];
        for (const item of value) {
          const key = field("key", item);
          const failureError = field("error", item);
          if (typeof key === "string" && typeof failureError === "string") failures.push({ key, error: failureError });
        }
        return failures.length ? failures : undefined;
      };
      const rollbackFailed = field("rollbackFailed") === true;
      const failedKeys = keysOf(field("failedKeys")) ?? (rollbackFailed ? keysOf(field("possiblyModifiedKeys")) : undefined);
      const errorKeys = keysOf(field("restoredKeys")) ?? keysOf(field("possiblyModifiedKeys"));
      const importedKeys = written ?? errorKeys;
      const code = field("code");
      const rollbackFailures = failuresOf(field("rollbackFailures"));
      recordAudit(audit, {
        action: "backup.restore_failed",
        actor,
        ip: request.ip,
        detail: {
          ...(backup ? { attemptedKeys: Object.keys(backup.data) } : {}),
          ...(importedKeys && importedKeys.length ? { keys: importedKeys } : {}),
          ...(failedKeys && failedKeys.length ? { failedKeys } : {}),
          ...(rollbackFailed ? { rollbackFailed: true } : {}),
          ...(typeof code === "string" ? { code } : {}),
          ...(rollbackFailures ? { rollbackFailures } : {}),
          error: formatError(error),
        },
      });
      throw error;
    }
  });
  if (backupTargets.dir || backupTargets.s3) {
    const stopBackups = scheduleBackups(() => backupNow({ trigger: "scheduled", actor: "system" }), (msg, extra) => app.log.warn(extra ?? {}, msg));
    app.addHook("onClose", async () => {
      await stopBackups();
    });
  }
}
