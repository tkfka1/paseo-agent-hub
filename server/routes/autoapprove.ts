import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";

/** Routes: auto-approve rules. */
export async function autoapproveRoutes(app: FastifyInstance, { autoApprover }: Ctx): Promise<void> {
  const ruleScope = z.discriminatedUnion("type", [
    z.object({ type: z.literal("all") }),
    z.object({ type: z.literal("group"), id: z.string().min(1).max(100) }),
    z.object({ type: z.literal("agent"), hostId: z.string().min(1).max(100), agentId: z.string().min(1).max(200) }),
  ]);
  app.get("/api/auto-approve", async () => autoApprover.list());
  app.post("/api/auto-approve", async (request) => {
    const body = z
      .object({ scope: ruleScope, tool: z.string().trim().min(1).max(100), commandPrefix: z.string().max(200).optional() })
      .parse(request.body);
    return autoApprover.add({ scope: body.scope, tool: body.tool, ...(body.commandPrefix?.trim() ? { commandPrefix: body.commandPrefix } : {}) });
  });
  app.patch("/api/auto-approve/:id", async (request) => {
    await autoApprover.update((request.params as Record<string, string>).id, z.object({ enabled: z.boolean().optional() }).parse(request.body));
    return { ok: true };
  });
  app.delete("/api/auto-approve/:id", async (request) => {
    await autoApprover.remove((request.params as Record<string, string>).id);
    return { ok: true };
  });
}
