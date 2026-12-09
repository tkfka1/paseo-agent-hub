import type { FastifyInstance } from "fastify";
import { z } from "zod";

/** Temporary: phones report their screen and layout sizes, so a gap seen on a real iPhone can be measured. */
export async function debugRoutes(app: FastifyInstance): Promise<void> {
  app.post("/api/debug/layout", { bodyLimit: 16 * 1024 }, async (request) => {
    const body = z.record(z.string(), z.unknown()).parse(request.body);
    app.log.info({ layout: body }, "layout report");
    return { ok: true };
  });
}
