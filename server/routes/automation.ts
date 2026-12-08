import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";

/** Routes: usage warnings, scheduled messages, saved prompts. */
export async function automationRoutes(app: FastifyInstance, { automation }: Ctx): Promise<void> {
  app.get("/api/automation", async () => automation.get());
  const agentKey = z.string().min(3).max(300);
  app.put("/api/automation", async (request) => {
    const body = z
      .object({
        usageAlert: z.object({ enabled: z.boolean(), threshold: z.number().int().min(50).max(100), toController: z.boolean() }).optional(),
        schedules: z
          .array(
            z.object({
              id: z.string().max(40).default(""),
              enabled: z.boolean(),
              agent: agentKey,
              text: z.string().min(1).max(20_000),
              time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
              days: z.array(z.number().int().min(0).max(6)).max(7),
              once: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
              mode: z.enum(["queue", "steer", "interrupt"]),
              lastRun: z.string().max(40).nullable().optional(),
              lastResult: z.string().max(400).nullable().optional(),
            }),
          )
          .max(100)
          .optional(),
        snippets: z.array(z.object({ id: z.string().max(40).default(""), title: z.string().min(1).max(80), text: z.string().min(1).max(20_000) })).max(200).optional(),
        timeZone: z.string().max(60).refine((tz) => { try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; } }, "알 수 없는 시간대").optional(),
      })
      .parse(request.body);
    return automation.set(body as any);
  });
  /** Check usage now (the "지금 확인" button). */
  app.post("/api/automation/usage-check", async () => ({ hits: await automation.checkUsage() }));
}
