import type { FastifyInstance } from "fastify";
import type {  Ctx } from "./ctx.js";
import { config } from "../config.js";
import { exportBackup, importBackup, parseBackup, runBackup, scheduleBackups } from "../backup.js";
import { Sealer } from "../storage.js";
import { actorOf } from "../audit.js";

/** Routes: backup. */
export async function backupRoutes(app: FastifyInstance, { manager, boards, thumbs, storage, notifier, publishBoards, records, audit }: Ctx): Promise<void> {
  app.get("/api/backup", async (_request, reply) => {
    reply.header("content-disposition", `attachment; filename="agent-hub-${new Date().toISOString().slice(0, 10)}.json"`);
    reply.header("cache-control", "no-store");
    return exportBackup(storage);
  });
  const sealer = new Sealer(config.encryptionKey);
  const backupTargets = { dir: config.backupDir, s3: config.backupS3 };
  let lastBackup: { at: string; ok: boolean; name?: string; error?: string } | null = null;
  const backupNow = async () => {
    try {
      const result = await runBackup(storage, sealer, backupTargets, config.backupKeep);
      lastBackup = { at: new Date().toISOString(), ok: true, name: result.name };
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
  app.post("/api/backup/run", async (request) => {
    if (!backupTargets.dir && !backupTargets.s3) throw Object.assign(new Error("자동 백업 대상이 없습니다."), { statusCode: 400 });
    const result = await backupNow();
    audit.record({ action: "backup.run", actor: actorOf(request), ip: request.ip, detail: { name: result.name, targets: result.targets } });
    return result;
  });
  app.addContentTypeParser("text/plain", { parseAs: "string", bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.post("/api/backup/restore", { bodyLimit: 20 * 1024 * 1024 }, async (request) => {
    const written = await importBackup(storage, parseBackup(request.body, sealer));
    await boards.load();
    await records.load();
  await thumbs.load();
    await manager.reload();
    await notifier.reload();
    publishBoards();
    audit.record({ action: "backup.restore", actor: actorOf(request), ip: request.ip, detail: { keys: written } });
    return { ok: true, restored: written };
  });
  if (backupTargets.dir || backupTargets.s3) scheduleBackups(backupNow, (msg, extra) => app.log.warn(extra ?? {}, msg));
}
