import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Ctx } from "./ctx.js";

/** Routes: audit trail (protected by the /api auth hook in index.ts). */
export async function auditRoutes(app: FastifyInstance, { audit }: Ctx): Promise<void> {
  app.get("/api/audit", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(1000).default(200) }).parse(request.query);
    return { entries: audit.list(limit) };
  });
}
