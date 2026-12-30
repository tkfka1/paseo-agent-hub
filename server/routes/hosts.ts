import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";
import { buildDirectConnection, withPassword } from "../probe.js";
import { actorOf, recordAudit } from "../audit.js";
import { RestoreGate } from "../restore.js";

/** Routes: hosts. */
export async function hostsRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const { manager, boards, publishBoards, audit, auth } = ctx;
  const gate = ctx.gate ?? new RestoreGate();
  const directInput = z.object({
    host: z.string().trim().min(1, "호스트를 입력하세요.").max(255),
    port: z.coerce.number().int(),
    useTls: z.boolean().default(false),
    password: z.string().max(1024).optional(),
  });
  const hostInput = z
    .object({
      label: z.string().max(80).default(""),
      connection: z.string().min(1).max(4096).optional(),
      /** Password for a pairing link or connection string that does not carry one. */
      password: z.string().max(1024).optional(),
      direct: directInput.optional(),
    })
    .refine((v) => Boolean(v.connection) !== Boolean(v.direct), "connection 또는 direct 중 하나만 보내세요.");
  app.get("/api/hosts", async () => manager.hosts());
  // Paseo plugins on a host: what is installed, turn one on or off, reload it, read its log.
  const pluginId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,80}$/i);
  app.get("/api/hosts/:hostId/plugins", async (request) => manager.connection((request.params as Record<string, string>).hostId!).plugins());
  app.post("/api/hosts/:hostId/plugins/:pluginId/:action", async (request) => {
    const params = z.object({ hostId: z.string().min(1).max(100), pluginId, action: z.enum(["enable", "disable", "reload"]) }).parse(request.params);
    await manager.connection(params.hostId).managePlugin(params.pluginId, params.action);
    recordAudit(audit, { action: `plugin.${params.action}`, actor: actorOf(request, auth), ip: request.ip, detail: { hostId: params.hostId, plugin: params.pluginId } });
    return manager.connection(params.hostId).plugins();
  });
  app.get("/api/hosts/:hostId/plugins/:pluginId/logs", async (request) => {
    const params = z.object({ hostId: z.string().min(1).max(100), pluginId }).parse(request.params);
    return { logs: await manager.connection(params.hostId).pluginLogs(params.pluginId) };
  });
  app.post("/api/hosts", async (request) => {
    const body = hostInput.parse(request.body);
    let connection = body.direct ? buildDirectConnection(body.direct) : body.connection!.trim();
    if (!body.direct && body.password) connection = withPassword(connection, body.password);
    const host = await gate.run(() => manager.add({ label: body.label, connection }));
    recordAudit(audit, { action: "host.added", actor: actorOf(request, auth), ip: request.ip, detail: { hostId: host.id, label: host.label } });
    return host;
  });
  app.patch("/api/hosts/:hostId", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const patch = z
      .object({
        label: z.string().max(80).optional(),
        connection: z.string().min(1).max(4096).optional(),
        password: z.string().max(1024).optional(),
        enabled: z.boolean().optional(),
      })
      .parse(request.body);
    const host = await gate.run(() => manager.update(hostId, patch));
    recordAudit(audit, { action: "host.updated", actor: actorOf(request, auth), ip: request.ip, detail: { hostId, changed: Object.keys(patch) } });
    return host;
  });
  app.delete("/api/hosts/:hostId", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    return gate.run(async () => {
      await manager.remove(hostId);
      await boards.forgetHost(hostId);
      manager.held.forgetHost(hostId);
      manager.turns.forgetHost(hostId);
      publishBoards();
      recordAudit(audit, { action: "host.removed", actor: actorOf(request, auth), ip: request.ip, detail: { hostId } });
      return { ok: true };
    });
  });
}
