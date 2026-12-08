import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";

/** Routes: hub settings (shared by every browser). */
export async function settingsRoutes(app: FastifyInstance, { manager, storage, localUsage, notifier }: Ctx): Promise<void> {
  const settingsSchema = z.object({
    notify: z.object({ permission: z.boolean(), finished: z.boolean(), error: z.boolean(), updates: z.boolean() }).partial().optional(),
  });
  type HubSettings = { notify: { permission: boolean; finished: boolean; error: boolean; updates: boolean } };
  const DEFAULT_SETTINGS: HubSettings = { notify: { permission: true, finished: true, error: true, updates: true } };
  let settings: HubSettings = { ...DEFAULT_SETTINGS, ...((await storage.get<HubSettings>("settings")) ?? {}) };
  settings.notify = { ...DEFAULT_SETTINGS.notify, ...(settings.notify ?? {}) };
  notifier.setFilter((kind) => settings.notify[kind]);
  app.get("/api/settings", async () => settings);
  app.patch("/api/settings", async (request) => {
    const patch = settingsSchema.parse(request.body);
    settings = { ...settings, notify: { ...settings.notify, ...(patch.notify ?? {}) } };
    await storage.set("settings", settings);
    return settings;
  });

  app.get("/api/usage", async (request) => {
    const force = (request.query as Record<string, string | undefined>)?.refresh === "1";
    const hosts = manager.hosts().filter((h) => h.status === "online");
    return {
      hosts: await Promise.all(
        hosts.map(async (h) => {
          try {
            return { hostId: h.id, label: h.label, providers: await manager.connection(h.id).providerUsage(force) };
          } catch (error) {
            return { hostId: h.id, label: h.label, providers: [], error: (error as Error).message };
          }
        }),
      ),
    };
  });

  // Usage Paseo does not report (Kiro credits, OpenCode tokens), read on each host with the tools' own CLIs.
  app.get("/api/usage/local", async (request) => {
    const force = (request.query as Record<string, string | undefined>)?.refresh === "1";
    const hosts = manager.hosts().filter((h) => h.status === "online");
    return { hosts: await Promise.all(hosts.map((h) => localUsage.get(h.id, h.label, force))) };
  });

  app.get("/api/hosts/:hostId/providers/:provider/toggles", async (request) => {
    const { hostId, provider } = request.params as Record<string, string>;
    const { cwd } = z.object({ cwd: z.string().max(4096).optional() }).parse(request.query);
    return { toggles: await manager.connection(hostId).providerToggles(provider, cwd || "/") };
  });
}
