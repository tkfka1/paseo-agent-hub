import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";
import { z } from "zod";
import { toAgentView } from "../views.js";
import { fullToolCall, slimEntries } from "../timeline.js";
import { randomUUID } from "node:crypto";
import { attachmentOptions } from "../stores.js";

/** Routes: directory; agents. */
export async function agentsRoutes(app: FastifyInstance, { manager, thumbs, uploads, timelineCache }: Ctx): Promise<void> {
  app.get("/api/state", async () => ({ hosts: manager.hosts(), agents: manager.agents(), workspaces: manager.workspaces() }));

  app.get("/api/hosts/:hostId/archived", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const result = await manager.api(hostId).agents.list({
      filter: { includeArchived: true },
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    } as any);
    return result.entries.map((entry: Any) => toAgentView(hostId, entry.agent)).filter((agent) => agent.archivedAt);
  });

  app.post("/api/hosts/:hostId/agents/:agentId/mode", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { modeId } = z.object({ modeId: z.string().min(1).max(100) }).parse(request.body);
    await manager.controlAgent(hostId, agentId, { mode: modeId });
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/seen", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    await manager.controlAgent(hostId, agentId, { seen: true });
    return { ok: true };
  });
  app.post("/api/seen", async (request) => {
    const { agents } = z.object({ agents: z.array(z.object({ hostId: z.string().min(1), agentId: z.string().min(1) })).max(500) }).parse(request.body);
    const byHost = new Map<string, string[]>();
    for (const a of agents) byHost.set(a.hostId, [...(byHost.get(a.hostId) ?? []), a.agentId]);
    await Promise.all([...byHost].map(([hostId, ids]) => manager.controlAgent(hostId, ids, { seen: true })));
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/options", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const patch = z.record(z.string().regex(/^[a-z0-9_.-]{1,60}$/i), z.union([z.boolean(), z.string().max(200), z.null()])).parse(request.body);
    await manager.api(hostId).agents.ref(agentId).setOptions(patch);
    return { ok: true };
  });
  app.delete("/api/hosts/:hostId/agents/:agentId/queued/:id", async (request) => {
    const { hostId, agentId, id } = request.params as Record<string, string>;
    return { withdrawn: await manager.connection(hostId).withdrawQueued(agentId, id) };
  });
  // Model and thinking level. Paseo applies them to a running agent too; the current turn keeps going and the next one uses them.
  app.post("/api/hosts/:hostId/agents/:agentId/model", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const body = z.object({ modelId: z.string().min(1).max(200).optional(), thinkingOptionId: z.string().max(100).nullable().optional() }).parse(request.body);
    const before = manager.connection(hostId).agents.get(agentId)?.model ?? null;
    await manager.controlAgent(hostId, agentId, {
      ...(body.modelId ? { model: body.modelId } : {}),
      ...(body.thinkingOptionId !== undefined ? { thinking: body.thinkingOptionId } : {}),
    });
    // The host says "ok" even when the agent's session does not take the model (an old session that
    // does not know a newer model): if nothing changed after a few seconds, say so instead of looking done.
    if (body.modelId && body.modelId !== before) {
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if ((manager.connection(hostId).agents.get(agentId)?.model ?? null) !== before) return { ok: true };
      }
      throw Object.assign(new Error("호스트가 모델을 바꾸지 못했습니다. 에이전트의 세션이 오래돼서 이 모델을 모르는 것일 수 있습니다. 더 보기(⋯) → 다시 로드를 한 뒤 다시 해 보세요."), { statusCode: 409, code: "model_not_applied" });
    }
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/queued/:id/promote", async (request) => {
    const { hostId, agentId, id } = request.params as Record<string, string>;
    const { behavior } = z.object({ behavior: z.enum(["steer", "interrupt"]) }).parse(request.body);
    return { promoted: await manager.connection(hostId).promoteQueued(agentId, id, behavior) };
  });
  app.put("/api/hosts/:hostId/agents/:agentId/queued/:id", async (request) => {
    const { hostId, agentId, id } = request.params as Record<string, string>;
    const { text } = z.object({ text: z.string().trim().min(1).max(200_000) }).parse(request.body);
    await manager.connection(hostId).editQueued(agentId, id, text);
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/unarchive", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    await manager.connection(hostId).unarchive(agentId);
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/stop", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    await manager.controlAgent(hostId, agentId, { stop: true });
    return { ok: true };
  });
  /**
   * 다시 로드: Paseo reopens the provider session with the current settings (and session hooks).
   * A running turn is interrupted. The conversation stays.
   */
  app.post("/api/hosts/:hostId/agents/:agentId/reload", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    await manager.api(hostId).agents.ref(agentId).reload();
    timelineCache.forget(hostId, agentId);
    return { ok: true };
  });
  app.post("/api/hosts/:hostId/agents/:agentId/rename", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const body = z.object({ name: z.string().trim().min(1, "이름을 입력해 주세요.").max(200) }).parse(request.body);
    await manager.renameAgent(hostId, agentId, body.name);
    return { ok: true };
  });
  app.get("/api/hosts/:hostId/agents/:agentId/timeline", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const query = request.query as Record<string, string | undefined>;
    // The latest page: from the hub's memory when it is certainly current, otherwise from the host (and kept).
    if (!query.cursor && Number(query.limit ?? 150) === 150) {
      const cached = query.fresh ? undefined : timelineCache.get(hostId, agentId);
      return cached ?? (await timelineCache.read(hostId, agentId));
    }
    const options: Any = { direction: "before", limit: Math.min(Number(query.limit ?? 200), 500), projection: "projected" };
    if (query.cursor) options.cursor = JSON.parse(String(query.cursor));
    const page: Any = await manager.api(hostId).agents.ref(agentId).timeline.refetch(options);
    return {
      entries: slimEntries(hostId, agentId, page.entries),
      startCursor: page.startCursor ?? null,
      endCursor: page.endCursor ?? null,
      hasOlder: page.hasOlder ?? false,
      hasNewer: page.hasNewer ?? false,
      agent: page.agent ? toAgentView(hostId, page.agent) : null,
    };
  });

  /** The message box got focus: load the agent on its host now, so the first message does not wait for it. */
  app.post("/api/hosts/:hostId/agents/:agentId/warm", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    return { started: manager.connection(hostId).warm(agentId) };
  });

  app.get("/api/hosts/:hostId/agents/:agentId/subagents", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    return { subagents: await manager.connection(hostId).subagents(agentId) };
  });
  app.get("/api/hosts/:hostId/agents/:agentId/subagents/:subId/timeline", async (request) => {
    const { hostId, agentId, subId } = request.params as Record<string, string>;
    const limit = Math.min(Math.max(Number((request.query as Record<string, string | undefined>).limit ?? 150) || 150, 1), 500);
    const page = await manager.connection(hostId).subagentTimeline(agentId, subId, limit);
    return { ...page, entries: slimEntries(hostId, agentId, page.entries) };
  });

  /** 다시 보내기: the agent's last user message again (after an error). Images are not re-sent. */
  app.post("/api/hosts/:hostId/agents/:agentId/retry", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const page: Any = await manager.api(hostId).agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200, projection: "projected" } as any);
    const last = [...(page.entries ?? [])].reverse().find((e: Any) => e.item?.type === "user_message" && String(e.item.text ?? "").trim());
    if (!last) throw Object.assign(new Error("다시 보낼 메시지가 없습니다."), { statusCode: 404 });
    const text = String(last.item.text);
    await manager.connection(hostId).send(agentId, text, { activeTurnBehavior: "queue" });
    return { text: text.slice(0, 200) };
  });

  /**
   * 이 메시지로 되돌리기: the agent goes back to just before one of its user messages. That message and
   * everything after it leave the conversation; with "files" or "both" the files go back as well.
   * Which of the three an agent can do is up to its provider (agent.rewind).
   */
  app.post("/api/hosts/:hostId/agents/:agentId/rewind", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { messageId, mode } = z.object({ messageId: z.string().min(1).max(200), mode: z.enum(["conversation", "files", "both"]) }).parse(request.body);
    const view = manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
    if (!view) throw Object.assign(new Error("에이전트를 찾을 수 없습니다."), { statusCode: 404 });
    if (!view.rewind[mode]) throw Object.assign(new Error("이 에이전트는 그 방식으로 되돌릴 수 없습니다."), { statusCode: 400, code: "rewind_unsupported" });
    if (view.status === "running" || view.status === "initializing") throw Object.assign(new Error("작업이 끝난 뒤에 되돌릴 수 있습니다."), { statusCode: 409, code: "rewind_busy" });
    await manager.connection(hostId).rewind(agentId, messageId, mode);
    request.log.warn({ hostId, agentId, mode }, "agent rewound to a message");
    timelineCache.forget(hostId, agentId);
    return { ok: true };
  });

  /** One tool call in full (the list clips long output). */
  app.get("/api/hosts/:hostId/agents/:agentId/tool/:callId", async (request) => {
    const { hostId, agentId, callId } = request.params as Record<string, string>;
    let item = fullToolCall(hostId, agentId, callId);
    if (!item) {
      // Not seen since the hub started: look for it in the recent timeline.
      const page: Any = await manager.api(hostId).agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 500, projection: "projected" } as any);
      item = (page.entries ?? []).map((e: Any) => e.item).find((it: Any) => it?.type === "tool_call" && it.callId === callId);
    }
    if (!item) throw Object.assign(new Error("이 도구 기록을 찾지 못했습니다. 대화를 다시 열어 보세요."), { statusCode: 404 });
    return item;
  });

  const imageSchema = z.object({
    mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
    data: z.string().max(14_000_000).regex(/^[A-Za-z0-9+/=]+$/),
  });
  app.post("/api/hosts/:hostId/agents/:agentId/send", { bodyLimit: 48 * 1024 * 1024 }, async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { text, images, files: fileIds, thumbs: previews, behavior, oneByOne, switchTo } = z
      .object({
        text: z.string().max(200_000),
        // With "queue": hold it in the hub and hand it over after the agent finishes the turn before.
        oneByOne: z.boolean().optional(),
        // What happens when the agent is busy: wait for the turn, join it, or stop it and start over.
        behavior: z.enum(["queue", "steer", "interrupt"]).optional(),
        images: z.array(imageSchema).max(6).optional(),
        // Files dragged into the chat: the ids from the upload route (see uploads.ts).
        files: z.array(z.string().min(1).max(100)).max(10).optional(),
        thumbs: z.array(z.string().max(120_000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/)).max(6).optional(),
        // Send this message with another AI tool (the chat moves over to it).
        switchTo: z.object({ provider: z.string().min(1).max(100), model: z.string().min(1).max(200).optional(), thinkingOptionId: z.string().min(1).max(100).optional() }).optional(),
      })
      .refine((b) => b.text.trim() || b.images?.length || b.files?.length, "empty message")
      .parse(request.body);
    const files = fileIds?.length ? uploads.resolve(hostId, agentId, fileIds) : undefined;
    const view = manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
    const busy = view && (view.status === "running" || view.status === "initializing" || (view.queued?.length ?? 0) > 0);
    const messageId = images?.length || files?.length ? randomUUID() : undefined;
    const savePreviews = async () => {
      // The message is already sent (or held); a failed preview save must not report it as failed.
      const failed = (what: string) => (error: Error) => request.log.warn({ error: error.message.split("\n")[0] }, `${what} not saved`);
      if (messageId && previews?.length) await thumbs.put(messageId, previews).catch(failed("thumbnail"));
      if (messageId && files?.length) await thumbs.putFiles(messageId, files.map((f) => ({ fileName: f.fileName, size: f.size, mimeType: f.mimeType }))).catch(failed("file names"));
    };
    if (switchTo) {
      if (view && view.provider === switchTo.provider) throw Object.assign(new Error("이미 그 AI로 돌고 있습니다."), { statusCode: 400 });
      if (busy) throw Object.assign(new Error("작업이 끝난 뒤에 AI를 바꿀 수 있습니다. 멈추거나 끝날 때까지 기다려 주세요."), { statusCode: 409 });
      const options: Any = attachmentOptions(messageId ? { images, files, messageId } : undefined);
      const result = await manager.connection(hostId).switchProvider(agentId, text, switchTo, options);
      await savePreviews();
      return { ok: true, messageId: messageId ?? null, queued: result.queued };
    }
    // One at a time: held in order with the text-only ones, images and all.
    if (behavior === "queue" && oneByOne && busy) {
      manager.connection(hostId).hold(agentId, text, messageId ? { images, files, messageId } : undefined);
      await savePreviews();
      return { ok: true, messageId: messageId ?? null, queued: true };
    }
    const options: Any = {};
    Object.assign(options, attachmentOptions(messageId ? { images, files, messageId } : undefined));
    if (behavior) options.activeTurnBehavior = behavior;
    const result = await manager.connection(hostId).send(agentId, text, options);
    await savePreviews();
    return { ok: true, messageId: messageId ?? null, queued: result.queued };
  });

  app.post("/api/thumbs", async (request) => {
    const { ids } = z.object({ ids: z.array(z.string().max(100)).max(200) }).parse(request.body);
    return { thumbs: await thumbs.get(ids), files: await thumbs.getFiles(ids) };
  });

  /** Pictures and videos in replies. Answers byte ranges: Safari plays a video only that way. */
  app.get("/api/hosts/:hostId/agents/:agentId/media", async (request, reply) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { path } = z.object({ path: z.string().min(1).max(4096) }).parse(request.query);
    const media = await manager.connection(hostId).readMedia(agentId, path);
    const all = Buffer.from(media.bytes);
    reply.header("content-type", media.mime);
    reply.header("accept-ranges", "bytes");
    reply.header("cache-control", "private, max-age=3600");
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-disposition", "inline");
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ""));
    if (range && all.length) {
      let start = range[1] ? Number(range[1]) : all.length - Number(range[2]);
      let end = range[1] && range[2] ? Number(range[2]) : all.length - 1;
      start = Math.max(0, start);
      end = Math.min(all.length - 1, end);
      if (start > end) return reply.code(416).header("content-range", `bytes */${all.length}`).send();
      return reply.code(206).header("content-range", `bytes ${start}-${end}/${all.length}`).send(all.subarray(start, end + 1));
    }
    return reply.send(all);
  });

  app.get("/api/hosts/:hostId/agents/:agentId/image", async (request, reply) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { path } = z.object({ path: z.string().min(1).max(4096) }).parse(request.query);
    const image = await manager.connection(hostId).readImage(agentId, path);
    reply.header("content-type", image.mime);
    reply.header("cache-control", "private, max-age=86400");
    reply.header("x-content-type-options", "nosniff");
    return reply.send(Buffer.from(image.bytes));
  });

  app.post("/api/hosts/:hostId/workspaces/:workspaceId/title", async (request) => {
    const { hostId, workspaceId } = request.params as Record<string, string>;
    const { title } = z.object({ title: z.string().trim().max(200) }).parse(request.body);
    await manager.connection(hostId).setWorkspaceTitle(workspaceId, title || null);
    return { ok: true };
  });

  app.get("/api/hosts/:hostId/agents/:agentId/stats", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    return manager.connection(hostId).agentStats(agentId);
  });

  app.get("/api/hosts/:hostId/info", async (request) => manager.connection((request.params as Record<string, string>).hostId).daemonInfo());
  app.post("/api/hosts/:hostId/maintain", async (request) => {
    const { hostId } = request.params as Record<string, string>;
    const body = z
      .object({ action: z.enum(["check", "update-provider", "update-daemon", "restart"]), provider: z.string().max(50).optional() })
      .refine((b) => (b.action === "check" || b.action === "update-provider" ? Boolean(b.provider) : true), "provider required")
      .parse(request.body);
    app.log.info({ hostId, ...body }, "host maintenance");
    return { result: await manager.connection(hostId).maintain(body.action, body.provider) };
  });
}
