import type { FastifyInstance } from "fastify";
import type {  Ctx } from "./ctx.js";
import { z } from "zod";
import { config } from "../config.js";

/** Routes: push notifications. */
export async function pushRoutes(app: FastifyInstance, { notifier }: Ctx): Promise<void> {
  const pushSub = z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({ p256dh: z.string().max(256), auth: z.string().max(128) }),
  });
  // Build id of the frontend being served, so open tabs can notice a deploy and reload.
  const webVersion = await (async () => {
    try {
      const { readFile } = await import("node:fs/promises");
      const { createHash } = await import("node:crypto");
      const html = await readFile(`${config.webDir}/index.html`, "utf8");
      return createHash("sha256").update(html).digest("hex").slice(0, 12);
    } catch {
      return "dev";
    }
  })();
  app.get("/api/version", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    return { version: webVersion };
  });

  app.get("/api/push/key", async () => ({ publicKey: notifier.publicKey }));
  app.post("/api/push/status", async (request) => ({ subscribed: notifier.has(z.object({ endpoint: z.string() }).parse(request.body).endpoint) }));
  app.post("/api/push/subscribe", async (request) => {
    const body = z.object({ subscription: pushSub, label: z.string().max(80).optional() }).parse(request.body);
    await notifier.subscribe(body.subscription, body.label);
    return { ok: true };
  });
  app.post("/api/push/unsubscribe", async (request) => {
    await notifier.unsubscribe(z.object({ endpoint: z.string() }).parse(request.body).endpoint);
    return { ok: true };
  });
  app.post("/api/push/test", async () => ({
    delivered: await notifier.send({ title: "Paseo 에이전트허브", body: "알림이 켜졌습니다.", url: "./#/", tag: "test" }),
  }));
}
