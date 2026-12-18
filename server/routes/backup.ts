import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { config } from "../config.js";
import { exportBackup, parseBackup, runBackup, scheduleBackups } from "../backup.js";
import { restoreBackup } from "../restore.js";
import { Sealer } from "../storage.js";

/** Routes: backup. */
export async function backupRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const { storage, gate } = ctx;
  app.get("/api/backup", async (_request, reply) => {
    reply.header("content-disposition", `attachment; filename="agent-hub-${new Date().toISOString().slice(0, 10)}.json"`);
    reply.header("cache-control", "no-store");
    return gate.run(() => exportBackup(storage));
  });
  const sealer = new Sealer(config.encryptionKey);
  const backupTargets = { dir: config.backupDir, s3: config.backupS3 };
  let lastBackup: { at: string; ok: boolean; name?: string; warnings?: string[]; error?: string } | null = null;
  const backupNow = async () => {
    try {
      const result = await gate.run(() => runBackup(storage, sealer, backupTargets, config.backupKeep));
      if (result.warnings.length) app.log.warn({ warnings: result.warnings }, "backup completed with warnings");
      lastBackup = { at: new Date().toISOString(), ok: true, name: result.name, ...(result.warnings.length ? { warnings: result.warnings } : {}) };
      return result;
    } catch (error) {
      lastBackup = { at: new Date().toISOString(), ok: false, error: (error as Error).message };
      throw error;
    }
  };
  app.get("/api/backup/status", async () => ({
    scheduled: Boolean(backupTargets.dir || backupTargets.s3),
    targets: [backupTargets.dir ? "dir" : null, backupTargets.s3 ? "s3" : null].filter(Boolean),
    encrypted: Boolean(config.encryptionKey),
    last: lastBackup,
  }));
  app.post("/api/backup/run", async () => {
    if (!backupTargets.dir && !backupTargets.s3) throw Object.assign(new Error("자동 백업 대상이 없습니다."), { statusCode: 400 });
    return backupNow();
  });
  app.addContentTypeParser("text/plain", { parseAs: "string", bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.post("/api/backup/restore", { bodyLimit: 20 * 1024 * 1024 }, async (request) => {
    const restored = await restoreBackup(ctx, parseBackup(request.body, sealer));
    return { ok: true, restored };
  });
  if (backupTargets.dir || backupTargets.s3) scheduleBackups(backupNow, (msg, extra) => app.log.warn(extra ?? {}, msg));
}
