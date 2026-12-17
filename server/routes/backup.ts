import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { config } from "../config.js";
import { exportBackup, importBackup, parseBackup, runBackup, scheduleBackups } from "../backup.js";
import { formatError } from "../autoapprove.js";
import { reloadAfterRestore } from "../restore.js";
import { Sealer } from "../storage.js";
import { actorOf, recordAudit } from "../audit.js";

/** Routes: backup. */
export async function backupRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const { storage, audit, auth } = ctx;
  app.get("/api/backup", async (_request, reply) => {
    reply.header("content-disposition", `attachment; filename="agent-hub-${new Date().toISOString().slice(0, 10)}.json"`);
    reply.header("cache-control", "no-store");
    return exportBackup(storage);
  });
  const sealer = new Sealer(config.encryptionKey);
  const backupTargets = { dir: config.backupDir, s3: config.backupS3 };
  let lastBackup: { at: string; ok: boolean; name?: string; error?: string } | null = null;
  const backupNow = async (run: { trigger: "manual" | "scheduled"; actor: string; ip?: string }) => {
    try {
      const result = await runBackup(storage, sealer, backupTargets, config.backupKeep);
      lastBackup = { at: new Date().toISOString(), ok: true, name: result.name };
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
    let written: string[] | undefined;
    try {
      written = await importBackup(storage, parseBackup(request.body, sealer));
      await reloadAfterRestore(ctx);
      recordAudit(audit, { action: "backup.restore", actor, ip: request.ip, detail: { ok: true, keys: written } });
      return { ok: true, restored: written };
    } catch (error) {
      recordAudit(audit, {
        action: "backup.restore_failed",
        actor,
        ip: request.ip,
        detail: { ...(written ? { keys: written } : {}), error: formatError(error) },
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
