import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";
import { actorOf, recordAudit } from "../audit.js";

/** Routes: auto-approve rules. */
export async function autoapproveRoutes(app: FastifyInstance, { autoApprover, audit, auth }: Ctx): Promise<void> {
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
    const rule = await autoApprover.add({ scope: body.scope, tool: body.tool, ...(body.commandPrefix?.trim() ? { commandPrefix: body.commandPrefix } : {}) });
    recordAudit(audit, {
      action: "auto_approve.rule_added",
      actor: actorOf(request, auth),
      ip: request.ip,
      detail: { ruleId: rule.id, tool: rule.tool, scope: rule.scope.type, hasCommandPrefix: Boolean(rule.commandPrefix) },
    });
    return rule;
  });
  app.patch("/api/auto-approve/:id", async (request) => {
    const id = (request.params as Record<string, string>).id;
    const patch = z.object({ enabled: z.boolean().optional() }).parse(request.body);
    const changed = await autoApprover.update(id, patch);
    if (changed) {
      recordAudit(audit, { action: "auto_approve.rule_updated", actor: actorOf(request, auth), ip: request.ip, detail: { ruleId: id, ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}) } });
    }
    return { ok: true, changed };
  });
  app.delete("/api/auto-approve/:id", async (request) => {
    const id = (request.params as Record<string, string>).id;
    const changed = await autoApprover.remove(id);
    if (changed) recordAudit(audit, { action: "auto_approve.rule_removed", actor: actorOf(request, auth), ip: request.ip, detail: { ruleId: id } });
    return { ok: changed };
  });
}
