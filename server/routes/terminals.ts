import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";
import { z } from "zod";

/** Routes: terminals. */
export async function terminalsRoutes(app: FastifyInstance, { manager }: Ctx): Promise<void> {
  app.get("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
    const { hostId, workspaceId } = request.params as Any;
    const result: Any = await manager.api(hostId).terminals.list({ workspaceId });
    return result.entries;
  });
  app.post("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
    const { hostId, workspaceId } = request.params as Any;
    const handle: Any = await manager.api(hostId).terminals.create({ workspaceId, size: { rows: 40, cols: 120 } } as any);
    return handle.current();
  });
  app.get("/api/hosts/:hostId/terminals/:terminalId/capture", async (request) => {
    const { hostId, terminalId } = request.params as Any;
    return manager.api(hostId).terminals.ref(terminalId).capture({ start: -400, stripAnsi: true } as any);
  });
  app.post("/api/hosts/:hostId/terminals/:terminalId/input", async (request) => {
    const { hostId, terminalId } = request.params as Any;
    const body = z.object({ text: z.string().max(100_000).optional(), keys: z.string().max(200).optional() }).parse(request.body);
    const terminal = manager.api(hostId).terminals.ref(terminalId);
    if (body.text) terminal.write(body.text);
    if (body.keys) terminal.sendKeys([body.keys] as any);
    return { ok: true };
  });
  app.delete("/api/hosts/:hostId/terminals/:terminalId", async (request) => {
    const { hostId, terminalId } = request.params as Any;
    await manager.api(hostId).terminals.ref(terminalId).kill();
    return { ok: true };
  });
}
