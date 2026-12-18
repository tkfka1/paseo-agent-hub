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
