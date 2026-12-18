import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";
import { actorOf, recordAudit } from "../audit.js";
import { z } from "zod";

/** Routes: files in an agent's working folder. */
export async function filesRoutes(app: FastifyInstance, { manager, audit, auth }: Ctx): Promise<void> {
  // Relative to the agent's folder only: no "..", no absolute or drive paths.
  const filePath = z
    .string()
    .max(4096)
    .refine((p) => !p.split(/[\\/]/).includes("..") && !/^([\\/]|[a-zA-Z]:)/.test(p), "invalid path");
  app.get("/api/hosts/:hostId/agents/:agentId/files", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { path } = z.object({ path: filePath.optional() }).parse(request.query);
    return manager.connection(hostId).listFiles(agentId, path ?? ".");
  });
  const PREVIEW_BYTES = 1_000_000;
  app.get("/api/hosts/:hostId/agents/:agentId/file", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { path } = z.object({ path: filePath.min(1) }).parse(request.query);
    const f = await manager.connection(hostId).readAgentFile(agentId, path, PREVIEW_BYTES + 1);
    const truncated = f.bytes.length > PREVIEW_BYTES || f.size > PREVIEW_BYTES;
    const text = f.kind === "text" || /^text\/|json|xml|javascript|typescript|yaml|toml|x-sh/.test(f.mime);
    return {
      path,
      mime: f.mime,
      size: f.size,
      kind: text ? "text" : f.mime.startsWith("image/") ? "image" : "binary",
      truncated,
      ...(text ? { text: Buffer.from(f.bytes.subarray(0, PREVIEW_BYTES)).toString("utf8") } : {}),
    };
  });
  app.get("/api/hosts/:hostId/agents/:agentId/file/raw", async (request, reply) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { path, download } = z.object({ path: filePath.min(1), download: z.string().optional() }).parse(request.query);
    const f = await manager.connection(hostId).readAgentFile(agentId, path, 50_000_000);
    const name = path.split("/").pop() || "file";
    // Images render inline; everything else downloads, so a file can never run as a page on the hub's origin.
    const inline = /^image\/(png|jpeg|gif|webp|avif)$/.test(f.mime) && download === undefined;
    // PDFs show in the files panel's frame: the browser's own viewer, no scripts of the hub, framed only by the hub.
    const pdf = download === undefined && /\.pdf$/i.test(name) && Buffer.from(f.bytes.slice(0, 5)).toString("latin1") === "%PDF-";
    if (pdf) {
      reply.header("content-type", "application/pdf");
      reply.header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
      reply.header("content-security-policy", "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
      reply.header("x-frame-options", "SAMEORIGIN");
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "private, no-store");
      return reply.send(Buffer.from(f.bytes));
    }
    reply.header("content-type", inline ? f.mime : "application/octet-stream");
    reply.header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "private, no-store");
    return reply.send(Buffer.from(f.bytes));
  });

  app.get("/api/hosts/:hostId/providers/:provider/modes", async (request) => {
    const { hostId, provider } = request.params as Record<string, string>;
    const { cwd } = z.object({ cwd: z.string().max(4096).optional() }).parse(request.query);
    return { modes: await manager.connection(hostId).providerModes(provider, cwd) };
  });

  app.get("/api/search", async (request) => {
    const { q } = z.object({ q: z.string().trim().min(2).max(200) }).parse(request.query);
    const hostIds = manager.hosts().map((h) => h.id);
    const lists = await Promise.all(
      hostIds.map(async (hostId) =>
        (await manager.connection(hostId).searchAgents(q, 30).catch(() => [])).map((r) => ({ hostId, ...r })),
      ),
    );
    return { results: lists.flat().slice(0, 60) };
  });

  app.post("/api/hosts/:hostId/agents/:agentId/permission", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const body = z
      .object({
        requestId: z.string().min(1),
        behavior: z.enum(["allow", "deny"]),
        selectedActionId: z.string().optional(),
        message: z.string().max(4000).optional(),
        interrupt: z.boolean().optional(),
        // Provider-defined rule updates offered in the request's `suggestions` ("always allow …").
        updatedPermissions: z.array(z.record(z.string(), z.unknown())).max(10).optional(),
        // Answers to a question request: { answers: { [question text]: "chosen label" } }.
        updatedInput: z.record(z.string(), z.unknown()).optional(),
      })
      .parse(request.body);
    const response: Any = { behavior: body.behavior };
    if (body.selectedActionId) response.selectedActionId = body.selectedActionId;
    if (body.behavior === "deny" && body.message) response.message = body.message;
    if (body.behavior === "deny" && body.interrupt) response.interrupt = true;
    if (body.behavior === "allow" && body.updatedPermissions?.length) response.updatedPermissions = body.updatedPermissions;
    if (body.behavior === "allow" && body.updatedInput) response.updatedInput = body.updatedInput;
    await manager.api(hostId).agents.ref(agentId).respondToPermission({ requestId: body.requestId, response } as any);
    recordAudit(audit, { action: "permission.responded", actor: actorOf(request, auth), ip: request.ip, detail: { hostId, agentId, requestId: body.requestId, behavior: body.behavior } });
    return { ok: true };
  });

  app.post("/api/hosts/:hostId/agents/:agentId/archive", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    return manager.api(hostId).agents.ref(agentId).archive();
  });

  app.get("/api/hosts/:hostId/providers", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const snapshot: Any = await manager.api(hostId).providers.snapshot();
    return readyProviders(snapshot.entries);
  });

  /**
   * 프로바이더 새로고침: the daemon looks for its providers again and reloads their model lists.
   * Returns the ready ones (as GET) and the others with their state, so the page can say why one is missing.
   */
  app.post("/api/hosts/:hostId/providers/refresh", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const providers = manager.api(hostId).providers;
    await providers.refresh();
    const snapshot: Any = await providers.waitForReady({ timeoutMs: 45_000 } as any).catch(() => providers.snapshot());
    return {
      providers: readyProviders(snapshot.entries),
      others: (snapshot.entries as Any[])
        .filter((e) => e.enabled !== false && e.status !== "ready")
        .map((e) => ({ provider: e.provider, label: e.label ?? e.provider, status: e.status, error: e.error ?? null })),
      at: new Date().toISOString(),
    };
  });

  function readyProviders(entries: Any[]) {
    return entries
      .filter((entry: Any) => entry.enabled !== false && entry.status === "ready")
      .map((entry: Any) => ({
        provider: entry.provider,
        label: entry.label,
        defaultModeId: entry.defaultModeId ?? null,
        modes: (entry.modes ?? []).map((mode: Any) => ({ id: mode.id, label: mode.label ?? mode.id })),
        models: (entry.models ?? []).map((model: Any) => ({
          id: model.id,
          label: model.label ?? model.id,
          isDefault: !!model.isDefault,
          thinkingOptions: (model.thinkingOptions ?? []).map((option: Any) => ({ id: option.id, label: option.label ?? option.id })),
        })),
      }));
  }

  app.post("/api/hosts/:hostId/agents", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const body = z
      .object({
        provider: z.string().min(1),
        model: z.string().min(1),
        modeId: z.string().optional(),
        thinkingOptionId: z.string().optional(),
        workspaceId: z.string().optional(),
        cwd: z.string().optional(),
        prompt: z.string().min(1).max(200_000),
        title: z.string().max(200).optional(),
        // Provider switches chosen up front, e.g. { auto_accept: true }.
        options: z.record(z.string().regex(/^[a-z0-9_.-]{1,60}$/i), z.boolean()).optional(),
      })
      .refine((value) => value.workspaceId || value.cwd, "workspaceId or cwd is required")
      .parse(request.body);
    const api = manager.api(hostId);
    const agentConfig: Any = { provider: `${body.provider}/${body.model}` };
    if (body.modeId) agentConfig.modeId = body.modeId;
    if (body.thinkingOptionId) agentConfig.thinkingOptionId = body.thinkingOptionId;
    if (body.options && Object.keys(body.options).length) agentConfig.options = body.options;
    const options: Any = { config: agentConfig, prompt: body.prompt, ...(body.title ? { title: body.title } : {}) };
    const handle: Any = body.workspaceId
      ? await api.workspaces.ref(body.workspaceId).agents.create(options as any)
      : await api.agents.create({ ...options, cwd: body.cwd } as any);
    return { hostId, agentId: handle.id };
  });
}
