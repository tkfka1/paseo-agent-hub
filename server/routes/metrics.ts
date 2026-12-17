import type { FastifyInstance } from "fastify";
import { renderMetrics } from "../metrics.js";

/** Routes: Prometheus text metrics. The /api auth hook in index.ts protects this route. */
export async function metricsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/metrics", async (_request, reply) => {
    reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
    reply.header("cache-control", "no-store");
    return renderMetrics();
  });
}
