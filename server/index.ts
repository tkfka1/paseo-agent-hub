import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { AttemptLimiter, SESSION_COOKIE, TokenAuth } from "./auth.js";
import { config } from "./config.js";
import { HostManager, toAgentView } from "./hosts.js";
import { BoardStore, COLORS } from "./boards.js";
import { exportBackup, importBackup, parseBackup, runBackup, scheduleBackups } from "./backup.js";
import { Sealer } from "./storage.js";
import { LocalUsage } from "./localusage.js";
import { AutoApprover } from "./autoapprove.js";
import { Notifier } from "./notify.js";
import { ThumbStore } from "./thumbs.js";
import { randomUUID } from "node:crypto";
import { buildDirectConnection, withPassword } from "./probe.js";
import { openStorage } from "./storage.js";
import { HostStore } from "./store.js";

type Any = Record<string, any>;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: config.trustProxy as any, bodyLimit: 8 * 1024 * 1024 });
const storage = await openStorage({
  databaseUrl: config.databaseUrl,
  oracle: config.oracle,
  dataDir: config.dataDir,
  encryptionKey: config.encryptionKey,
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});
app.log.info({ storage: storage.kind, encrypted: Boolean(config.encryptionKey) }, "storage ready");
const manager = new HostManager(new HostStore(storage));
const boards = new BoardStore(storage);
const thumbs = new ThumbStore(storage);

const localUsage = new LocalUsage(() => manager.hosts(), (id) => manager.connection(id));
localUsage.start();
const autoApprover = new AutoApprover(storage, manager, boards, (msg, extra) => app.log.warn(extra ?? {}, msg));
const notifier = new Notifier(
  storage,
  (hostId) => manager.hosts().find((h) => h.id === hostId)?.label ?? hostId,
  (msg, extra) => app.log.warn(extra ?? {}, msg),
);
/** Boards changes go to every browser through the same event bus as host updates. */
const publishBoards = () => manager.emit("boards", boards.get());

const { auth, generated, file: tokenFile } = await TokenAuth.create({
  token: config.token,
  dataDir: config.dataDir,
  storage,
  sessionDays: config.sessionDays,
});
if (generated) {
  // Printed once, on the start that created it. Afterwards read it from the file.
  console.log(`\n  Paseo Agent Hub access token (saved to ${tokenFile}):\n\n    ${generated}\n`);
} else if (tokenFile) {
  app.log.info({ tokenFile }, "access token loaded from file");
}
const loginLimiter = new AttemptLimiter(10, 60_000);

/** Static files and the login endpoint are public; everything else under /api needs a session. */
const PUBLIC_API = new Set(["/api/session", "/api/login", "/api/logout", "/api/version"]);
// Security headers for every response. The UI is one bundled script and its own styles, talks only to
// this origin (HTTP and WebSocket), shows images from here or data:/blob: URLs, and is never framed.
app.addHook("onSend", async (request, reply, payload) => {
  const host = String(request.headers["x-forwarded-host"] ?? request.headers.host ?? "").split(",")[0].trim();
  const ws = /^[\w.:[\]-]+$/.test(host) ? ` wss://${host} ws://${host}` : "";
  reply.header(
    "content-security-policy",
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      `connect-src 'self'${ws}`,
      "worker-src 'self'",
      "manifest-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; "),
  );
  reply.header("x-content-type-options", "nosniff");
  reply.header("x-frame-options", "DENY");
  reply.header("referrer-policy", "no-referrer");
  reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
  return payload;
});

app.addHook("onRequest", async (request, reply) => {
  const url = request.url.split("?")[0];
  if (!url.startsWith("/api/") || PUBLIC_API.has(url)) return;
  if (auth.isAuthorized(request.headers)) return;
  return reply.code(401).send({ error: "로그인이 필요합니다.", code: "unauthorized", detail: null });
});

function sessionCookie(request: { protocol: string }, value: string, maxAge: number): string {
  const secure = request.protocol === "https" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

app.setErrorHandler((error: Any, request, reply) => {
  if (error instanceof z.ZodError) {
    void reply.code(400).send({ error: error.issues[0]?.message ?? "잘못된 요청입니다.", code: "invalid_request", detail: null });
    return;
  }
  const status = error.statusCode ?? (error.code === "invalid_connection" ? 400 : 500);
  if (status >= 500) request.log.error(error);
  void reply.code(status).send({ error: error.message ?? String(error), code: error.code ?? null, detail: error.detail ?? null });
});

await app.register(fastifyWebsocket, { options: { maxPayload: 4 * 1024 * 1024 } });

app.get("/healthz", async () => ({ ok: true, storage: storage.kind, keepAlive: (storage as Any).lastKeepAlive ?? null }));
app.get("/api/session", async (request) => ({ authenticated: auth.isAuthorized(request.headers) }));
app.post("/api/login", async (request, reply) => {
  if (!loginLimiter.allow(request.ip)) {
    return reply.code(429).send({ error: "시도가 너무 많습니다. 잠시 후 다시 해보세요.", code: "rate_limited", detail: null });
  }
  const body = z.object({ token: z.string().max(512) }).parse(request.body);
  if (!auth.checkToken(body.token)) {
    request.log.warn({ ip: request.ip }, "login failed");
    return reply.code(401).send({ error: "토큰이 맞지 않습니다.", code: "invalid_token", detail: null });
  }
  const session = auth.issueSession();
  void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  return { authenticated: true };
});
app.post("/api/logout", async (request, reply) => {
  void reply.header("set-cookie", sessionCookie(request, "", 0));
  return { authenticated: false };
});

// ---- hosts -----------------------------------------------------------------
const directInput = z.object({
  host: z.string().trim().min(1, "호스트를 입력하세요.").max(255),
  port: z.coerce.number().int(),
  useTls: z.boolean().default(false),
  password: z.string().max(1024).optional(),
});
const hostInput = z
  .object({
    label: z.string().max(80).default(""),
    connection: z.string().min(1).max(4096).optional(),
    /** Password for a pairing link or connection string that does not carry one. */
    password: z.string().max(1024).optional(),
    direct: directInput.optional(),
  })
  .refine((v) => Boolean(v.connection) !== Boolean(v.direct), "connection 또는 direct 중 하나만 보내세요.");
app.get("/api/hosts", async () => manager.hosts());
app.post("/api/hosts", async (request) => {
  const body = hostInput.parse(request.body);
  let connection = body.direct ? buildDirectConnection(body.direct) : body.connection!.trim();
  if (!body.direct && body.password) connection = withPassword(connection, body.password);
  return manager.add({ label: body.label, connection });
});
app.patch("/api/hosts/:hostId", async (request) => {
  const { hostId } = request.params as Any;
  const patch = z
    .object({
      label: z.string().max(80).optional(),
      connection: z.string().min(1).max(4096).optional(),
      password: z.string().max(1024).optional(),
      enabled: z.boolean().optional(),
    })
    .parse(request.body);
  return manager.update(hostId, patch);
});
app.delete("/api/hosts/:hostId", async (request) => {
  const { hostId } = request.params as Any;
  await manager.remove(hostId);
  await boards.forgetHost(hostId);
  manager.held.forgetHost(hostId);
  manager.turns.forgetHost(hostId);
  publishBoards();
  return { ok: true };
});

// ---- auto-approve rules ---------------------------------------------------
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
  await autoApprover.update((request.params as Any).id, z.object({ enabled: z.boolean().optional() }).parse(request.body));
  return { ok: true };
});
app.delete("/api/auto-approve/:id", async (request) => {
  await autoApprover.remove((request.params as Any).id);
  return { ok: true };
});

// ---- backup ----------------------------------------------------------------
app.get("/api/backup", async (_request, reply) => {
  reply.header("content-disposition", `attachment; filename="agent-hub-${new Date().toISOString().slice(0, 10)}.json"`);
  reply.header("cache-control", "no-store");
  return exportBackup(storage);
});
const sealer = new Sealer(config.encryptionKey);
const backupTargets = { dir: config.backupDir, s3: config.backupS3 };
let lastBackup: { at: string; ok: boolean; name?: string; error?: string } | null = null;
const backupNow = async () => {
  try {
    const result = await runBackup(storage, sealer, backupTargets, config.backupKeep);
    lastBackup = { at: new Date().toISOString(), ok: true, name: result.name };
    return result;
  } catch (error) {
    lastBackup = { at: new Date().toISOString(), ok: false, error: (error as Error).message };
    throw error;
  }
};
app.get("/api/backup/status", async () => ({
  scheduled: Boolean(backupTargets.dir || backupTargets.s3),
  targets: [backupTargets.dir ? "dir" : null, backupTargets.s3 ? "s3" : null].filter(Boolean),
  encrypted: Boolean(config.encryptionKey),
  last: lastBackup,
}));
app.post("/api/backup/run", async () => {
  if (!backupTargets.dir && !backupTargets.s3) throw Object.assign(new Error("자동 백업 대상이 없습니다."), { statusCode: 400 });
  return backupNow();
});
app.addContentTypeParser("text/plain", { parseAs: "string", bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));
app.post("/api/backup/restore", { bodyLimit: 20 * 1024 * 1024 }, async (request) => {
  const written = await importBackup(storage, parseBackup(request.body, sealer));
  await boards.load();
await thumbs.load();
  await manager.reload();
  await notifier.reload();
  publishBoards();
  return { ok: true, restored: written };
});

// ---- push notifications --------------------------------------------------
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

// ---- boards (user mapping) ------------------------------------------------
app.get("/api/boards", async () => boards.get());
const colorInput = z.enum(COLORS as [string, ...string[]]);
app.post("/api/boards/groups", async (request) => {
  const body = z.object({ name: z.string().max(60), color: colorInput.optional() }).parse(request.body);
  const group = await boards.addGroup(body.name, body.color);
  publishBoards();
  return group;
});
app.patch("/api/boards/groups/:groupId", async (request) => {
  const body = z.object({ name: z.string().max(60).optional(), color: colorInput.optional(), hidden: z.boolean().optional() }).parse(request.body);
  await boards.updateGroup((request.params as Any).groupId, body);
  publishBoards();
  return boards.get();
});
app.delete("/api/boards/groups/:groupId", async (request) => {
  await boards.removeGroup((request.params as Any).groupId);
  publishBoards();
  return boards.get();
});
app.post("/api/boards/order", async (request) => {
  const body = z.object({ ids: z.array(z.string()).max(500) }).parse(request.body);
  await boards.reorder(body.ids);
  publishBoards();
  return boards.get();
});
// One shared notepad for the whole hub (the small memo next to the dock).
app.get("/api/scratch", async () => (await storage.get<{ text: string; at: string }>("scratch")) ?? { text: "", at: null });
app.put("/api/scratch", async (request) => {
  const { text } = z.object({ text: z.string().max(20000) }).parse(request.body);
  const value = { text: text.replace(/\r\n/g, "\n"), at: new Date().toISOString() };
  await storage.set("scratch", value);
  return value;
});
// ---- favorites and their controller agent -------------------------------------
/** What the controller agent is told about the favorites (and how to reach them). */
function favoritesBrief(controllerHostId: string | null): string {
  const views = manager.hosts();
  const lines = boards.get().favorites.map((key) => {
    const [hostId, agentId] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const agent = manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
    const host = views.find((h) => h.id === hostId);
    const where = hostId === controllerHostId ? "이 호스트" : `serverId ${host?.serverId ?? "알 수 없음"}`;
    return `- ${agent?.title ?? "(제목 없음)"} | ${agent?.provider ?? "?"}${agent?.model ? `/${agent.model}` : ""} | 호스트 ${host?.label ?? hostId} (${where}) | agentId ${agentId} | 상태 ${agent?.status ?? "알 수 없음"}`;
  });
  return [
    "[즐겨찾기 에이전트 현황]",
    lines.length ? lines.join("\n") : "(즐겨찾기한 에이전트가 없습니다)",
  ].join("\n");
}

const READ_ONLY_PASEO_TOOLS = ["list_agents", "get_agent_status", "get_agent_activity", "list_pending_permissions", "list_hosts", "list_workspaces"];

const CONTROLLER_ROLE = [
  "너는 사용자가 즐겨찾기한 Paseo 에이전트들을 관리하는 관제 에이전트다. 한국어로 짧고 분명하게 답한다.",
  "Paseo 도구(list_agents, get_agent_status, get_agent_activity, send_agent_prompt, respond_to_permission, list_pending_permissions 등)로 상태를 보고 지시한다.",
  "다른 호스트에 있는 에이전트는 아래 목록의 serverId를 serverId 인자로 넘겨서 다룬다. 그 호스트가 연결되지 않았다는 오류가 나면, 허브의 즐겨찾기 화면에서 '다른 호스트 연결'을 눌러 달라고 안내한다.",
  "사용자가 시키기 전에는 다른 에이전트에게 메시지를 보내거나, 멈추거나, 권한을 승인하지 않는다. 확인만 해서 보고한다.",
  "목록은 사용자가 '현황 알려주기'를 누를 때 새로 온다.",
].join("\n");

app.post("/api/favorites/controller", async (request) => {
  const body = z.object({ hostId: z.string().min(1), provider: z.string().min(1), model: z.string().min(1) }).parse(request.body);
  const conn = manager.connection(body.hostId);
  // Same folder choice as the usage probe: the most recently active agent's workspace.
  const recent = [...conn.agents.values()]
    .filter((a) => !a.archivedAt && a.workspaceId && conn.workspaces.has(a.workspaceId))
    .sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)))[0];
  const workspaceId = recent?.workspaceId ?? [...conn.workspaces.keys()][0];
  if (!workspaceId) throw Object.assign(new Error("이 호스트에 워크스페이스가 없습니다."), { statusCode: 400 });
  const prompt = `${CONTROLLER_ROLE}\n\n${favoritesBrief(body.hostId)}\n\n준비됐으면 지금 즐겨찾기 에이전트들의 상태를 한 줄씩 짧게 보고해라.`;
  const handle: Any = await manager
    .api(body.hostId)
    .workspaces.ref(workspaceId)
    .agents.create({
      config: { provider: `${body.provider}/${body.model}` },
      prompt,
      title: "즐겨찾기 관제",
    } as any);
  // Looking is free for the controller; anything that acts on another agent (send, stop, approve) still asks.
  // Tool names differ per provider (Kiro "Running: @paseo/x", Claude "mcp__paseo__x").
  for (const tool of READ_ONLY_PASEO_TOOLS)
    for (const name of [`Running: @paseo/${tool}`, `mcp__paseo__${tool}`, `paseo_${tool}`])
      await autoApprover.add({ scope: { type: "agent", hostId: body.hostId, agentId: handle.id }, tool: name }).catch(() => {});
  await boards.setController(`${body.hostId}:${handle.id}`);
  publishBoards();
  return { hostId: body.hostId, agentId: handle.id };
});

/** Sends the controller the current favorites list (the user's "현황 알려주기"). */
app.post("/api/favorites/brief", async () => {
  const key = boards.get().controller;
  if (!key) throw Object.assign(new Error("관제 에이전트가 없습니다."), { statusCode: 400 });
  const hostId = key.slice(0, key.indexOf(":"));
  const agentId = key.slice(key.indexOf(":") + 1);
  return manager.connection(hostId).send(agentId, `${favoritesBrief(hostId)}\n\n위 목록 기준으로 상태를 짧게 보고해라.`, { activeTurnBehavior: "queue" });
});

/**
 * Connects the controller's Paseo daemon to the hub's other hosts, so the controller can reach agents
 * there with Paseo's own tools (serverId). This hands that daemon (and its agents) access to those hosts,
 * so it only runs when the user presses the button.
 */
app.post("/api/favorites/link", async () => {
  const key = boards.get().controller;
  if (!key) throw Object.assign(new Error("관제 에이전트가 없습니다."), { statusCode: 400 });
  const hostId = key.slice(0, key.indexOf(":"));
  return { results: await manager.linkHosts(hostId) };
});

app.put("/api/boards/controller", async (request) => {
  const { hostId, agentId } = z.object({ hostId: z.string().min(1).max(100).optional(), agentId: z.string().min(1).max(200).optional() }).parse(request.body ?? {});
  await boards.setController(hostId && agentId ? `${hostId}:${agentId}` : null);
  publishBoards();
  return { ok: true };
});
app.put("/api/hosts/:hostId/agents/:agentId/favorite", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const { on } = z.object({ on: z.boolean() }).parse(request.body);
  await boards.setFavorite(hostId, agentId, on);
  publishBoards();
  return { ok: true };
});
app.put("/api/hosts/:hostId/agents/:agentId/note", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const { text } = z.object({ text: z.string().max(4000) }).parse(request.body);
  await boards.setNote(hostId, agentId, text);
  publishBoards();
  return { ok: true };
});
app.post("/api/boards/item-order", async (request) => {
  const body = z.object({ box: z.string().min(1).max(100), keys: z.array(z.string().min(1).max(300)).max(1000) }).parse(request.body);
  await boards.setOrder(body.box, body.keys);
  publishBoards();
  return { ok: true };
});
app.post("/api/boards/assign", async (request) => {
  const body = z
    .object({
      kind: z.enum(["agent", "workspace"]),
      hostId: z.string().min(1),
      id: z.string().min(1),
      groupId: z.string().nullable(),
    })
    .parse(request.body);
  await boards.assign({ kind: body.kind, hostId: body.hostId, id: body.id }, body.groupId);
  publishBoards();
  return boards.get();
});

// ---- directory -------------------------------------------------------------
app.get("/api/state", async () => ({ hosts: manager.hosts(), agents: manager.agents(), workspaces: manager.workspaces() }));

app.get("/api/hosts/:hostId/archived", async (request) => {
  const { hostId } = request.params as Any;
  const result = await manager.api(hostId).agents.list({
    filter: { includeArchived: true },
    sort: [{ key: "updated_at", direction: "desc" }],
    page: { limit: 200 },
  } as any);
  return result.entries.map((entry: Any) => toAgentView(hostId, entry.agent)).filter((agent) => agent.archivedAt);
});

// ---- agents ----------------------------------------------------------------
app.post("/api/hosts/:hostId/agents/:agentId/mode", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const { modeId } = z.object({ modeId: z.string().min(1).max(100) }).parse(request.body);
  await manager.controlAgent(hostId, agentId, { mode: modeId });
  return { ok: true };
});
app.post("/api/hosts/:hostId/agents/:agentId/seen", async (request) => {
  const { hostId, agentId } = request.params as Any;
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
  const { hostId, agentId } = request.params as Any;
  const patch = z.record(z.string().regex(/^[a-z0-9_.-]{1,60}$/i), z.union([z.boolean(), z.string().max(200), z.null()])).parse(request.body);
  await manager.api(hostId).agents.ref(agentId).setOptions(patch);
  return { ok: true };
});
app.delete("/api/hosts/:hostId/agents/:agentId/queued/:id", async (request) => {
  const { hostId, agentId, id } = request.params as Any;
  return { withdrawn: await manager.connection(hostId).withdrawQueued(agentId, id) };
});
// Model and thinking level. Paseo applies them to a running agent too; the current turn keeps going and the next one uses them.
app.post("/api/hosts/:hostId/agents/:agentId/model", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const body = z.object({ modelId: z.string().min(1).max(200).optional(), thinkingOptionId: z.string().max(100).nullable().optional() }).parse(request.body);
  await manager.controlAgent(hostId, agentId, {
    ...(body.modelId ? { model: body.modelId } : {}),
    ...(body.thinkingOptionId !== undefined ? { thinking: body.thinkingOptionId } : {}),
  });
  return { ok: true };
});
app.post("/api/hosts/:hostId/agents/:agentId/queued/:id/promote", async (request) => {
  const { hostId, agentId, id } = request.params as Any;
  const { behavior } = z.object({ behavior: z.enum(["steer", "interrupt"]) }).parse(request.body);
  return { promoted: await manager.connection(hostId).promoteQueued(agentId, id, behavior) };
});
app.put("/api/hosts/:hostId/agents/:agentId/queued/:id", async (request) => {
  const { hostId, agentId, id } = request.params as Any;
  const { text } = z.object({ text: z.string().trim().min(1).max(200_000) }).parse(request.body);
  await manager.connection(hostId).editQueued(agentId, id, text);
  return { ok: true };
});
app.post("/api/hosts/:hostId/agents/:agentId/unarchive", async (request) => {
  const { hostId, agentId } = request.params as Any;
  await manager.connection(hostId).unarchive(agentId);
  return { ok: true };
});
app.post("/api/hosts/:hostId/agents/:agentId/stop", async (request) => {
  const { hostId, agentId } = request.params as Any;
  await manager.controlAgent(hostId, agentId, { stop: true });
  return { ok: true };
});
app.post("/api/hosts/:hostId/agents/:agentId/rename", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const body = z.object({ name: z.string().trim().min(1, "이름을 입력해 주세요.").max(200) }).parse(request.body);
  await manager.renameAgent(hostId, agentId, body.name);
  return { ok: true };
});
app.get("/api/hosts/:hostId/agents/:agentId/timeline", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const query = request.query as Any;
  const options: Any = { direction: "before", limit: Math.min(Number(query.limit ?? 200), 500), projection: "projected" };
  if (query.cursor) options.cursor = JSON.parse(String(query.cursor));
  const page: Any = await manager.api(hostId).agents.ref(agentId).timeline.refetch(options);
  return {
    entries: page.entries,
    startCursor: page.startCursor ?? null,
    endCursor: page.endCursor ?? null,
    hasOlder: page.hasOlder ?? false,
    hasNewer: page.hasNewer ?? false,
    agent: page.agent ? toAgentView(hostId, page.agent) : null,
  };
});

const imageSchema = z.object({
  mimeType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: z.string().max(14_000_000).regex(/^[A-Za-z0-9+/=]+$/),
});
app.post("/api/hosts/:hostId/agents/:agentId/send", { bodyLimit: 48 * 1024 * 1024 }, async (request) => {
  const { hostId, agentId } = request.params as Any;
  const { text, images, thumbs: previews, behavior, oneByOne } = z
    .object({
      text: z.string().max(200_000),
      // With "queue": hold it in the hub and hand it over after the agent finishes the turn before.
      oneByOne: z.boolean().optional(),
      // What happens when the agent is busy: wait for the turn, join it, or stop it and start over.
      behavior: z.enum(["queue", "steer", "interrupt"]).optional(),
      images: z.array(imageSchema).max(6).optional(),
      thumbs: z.array(z.string().max(120_000).regex(/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/)).max(6).optional(),
    })
    .refine((b) => b.text.trim() || b.images?.length, "empty message")
    .parse(request.body);
  const view = manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
  const busy = view && (view.status === "running" || view.status === "initializing" || (view.queued?.length ?? 0) > 0);
  if (behavior === "queue" && oneByOne && busy && !images?.length) {
    manager.connection(hostId).hold(agentId, text);
    return { ok: true, messageId: null, queued: true };
  }
  const messageId = images?.length ? randomUUID() : undefined;
  const options: Any = {};
  if (images?.length) Object.assign(options, { images, messageId });
  if (behavior) options.activeTurnBehavior = behavior;
  const result = await manager.connection(hostId).send(agentId, text, options);
  if (messageId && previews?.length) await thumbs.put(messageId, previews);
  return { ok: true, messageId: messageId ?? null, queued: result.queued };
});

app.post("/api/thumbs", async (request) => {
  const { ids } = z.object({ ids: z.array(z.string().max(100)).max(200) }).parse(request.body);
  return { thumbs: await thumbs.get(ids) };
});

app.get("/api/hosts/:hostId/agents/:agentId/image", async (request, reply) => {
  const { hostId, agentId } = request.params as Any;
  const { path } = z.object({ path: z.string().min(1).max(4096) }).parse(request.query);
  const image = await manager.connection(hostId).readImage(agentId, path);
  reply.header("content-type", image.mime);
  reply.header("cache-control", "private, max-age=86400");
  reply.header("x-content-type-options", "nosniff");
  return reply.send(Buffer.from(image.bytes));
});

app.post("/api/hosts/:hostId/workspaces/:workspaceId/title", async (request) => {
  const { hostId, workspaceId } = request.params as Any;
  const { title } = z.object({ title: z.string().trim().max(200) }).parse(request.body);
  await manager.connection(hostId).setWorkspaceTitle(workspaceId, title || null);
  return { ok: true };
});

app.get("/api/hosts/:hostId/agents/:agentId/stats", async (request) => {
  const { hostId, agentId } = request.params as Any;
  return manager.connection(hostId).agentStats(agentId);
});

app.get("/api/hosts/:hostId/info", async (request) => manager.connection((request.params as Any).hostId).daemonInfo());
app.post("/api/hosts/:hostId/maintain", async (request) => {
  const { hostId } = request.params as Any;
  const body = z
    .object({ action: z.enum(["check", "update-provider", "update-daemon", "restart"]), provider: z.string().max(50).optional() })
    .refine((b) => (b.action === "check" || b.action === "update-provider" ? Boolean(b.provider) : true), "provider required")
    .parse(request.body);
  app.log.info({ hostId, ...body }, "host maintenance");
  return { result: await manager.connection(hostId).maintain(body.action, body.provider) };
});

// ---- hub settings (shared by every browser) ---------------------------------
const settingsSchema = z.object({
  notify: z.object({ permission: z.boolean(), finished: z.boolean(), error: z.boolean() }).partial().optional(),
});
type HubSettings = { notify: { permission: boolean; finished: boolean; error: boolean } };
const DEFAULT_SETTINGS: HubSettings = { notify: { permission: true, finished: true, error: true } };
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
  const force = (request.query as Any)?.refresh === "1";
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
  const force = (request.query as Any)?.refresh === "1";
  const hosts = manager.hosts().filter((h) => h.status === "online");
  return { hosts: await Promise.all(hosts.map((h) => localUsage.get(h.id, h.label, force))) };
});

app.get("/api/hosts/:hostId/providers/:provider/toggles", async (request) => {
  const { hostId, provider } = request.params as Any;
  const { cwd } = z.object({ cwd: z.string().max(4096).optional() }).parse(request.query);
  return { toggles: await manager.connection(hostId).providerToggles(provider, cwd || "/") };
});

// ---- files in an agent's working folder --------------------------------------
// Relative to the agent's folder only: no "..", no absolute or drive paths.
const filePath = z
  .string()
  .max(4096)
  .refine((p) => !p.split(/[\\/]/).includes("..") && !/^([\\/]|[a-zA-Z]:)/.test(p), "invalid path");
app.get("/api/hosts/:hostId/agents/:agentId/files", async (request) => {
  const { hostId, agentId } = request.params as Any;
  const { path } = z.object({ path: filePath.optional() }).parse(request.query);
  return manager.connection(hostId).listFiles(agentId, path ?? ".");
});
const PREVIEW_BYTES = 1_000_000;
app.get("/api/hosts/:hostId/agents/:agentId/file", async (request) => {
  const { hostId, agentId } = request.params as Any;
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
  const { hostId, agentId } = request.params as Any;
  const { path, download } = z.object({ path: filePath.min(1), download: z.string().optional() }).parse(request.query);
  const f = await manager.connection(hostId).readAgentFile(agentId, path, 50_000_000);
  const name = path.split("/").pop() || "file";
  // Images render inline; everything else downloads, so a file can never run as a page on the hub's origin.
  const inline = /^image\/(png|jpeg|gif|webp|avif)$/.test(f.mime) && download === undefined;
  reply.header("content-type", inline ? f.mime : "application/octet-stream");
  reply.header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`);
  reply.header("x-content-type-options", "nosniff");
  reply.header("cache-control", "private, no-store");
  return reply.send(Buffer.from(f.bytes));
});

app.get("/api/hosts/:hostId/providers/:provider/modes", async (request) => {
  const { hostId, provider } = request.params as Any;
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
  const { hostId, agentId } = request.params as Any;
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
  return { ok: true };
});

app.post("/api/hosts/:hostId/agents/:agentId/archive", async (request) => {
  const { hostId, agentId } = request.params as Any;
  return manager.api(hostId).agents.ref(agentId).archive();
});

app.get("/api/hosts/:hostId/providers", async (request) => {
  const { hostId } = request.params as Any;
  const snapshot: Any = await manager.api(hostId).providers.snapshot();
  return snapshot.entries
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
});

app.post("/api/hosts/:hostId/agents", async (request) => {
  const { hostId } = request.params as Any;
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

// ---- terminals -------------------------------------------------------------
app.get("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
  const { hostId, workspaceId } = request.params as Any;
  const result: Any = await manager.api(hostId).terminals.list({ workspaceId });
  return result.entries;
});
app.post("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
  const { hostId, workspaceId } = request.params as Any;
  const handle: Any = await manager.api(hostId).terminals.create({ workspaceId, size: { rows: 40, cols: 120 } } as any);
  return handle.current();
});
app.get("/api/hosts/:hostId/terminals/:terminalId/capture", async (request) => {
  const { hostId, terminalId } = request.params as Any;
  return manager.api(hostId).terminals.ref(terminalId).capture({ start: -400, stripAnsi: true } as any);
});
app.post("/api/hosts/:hostId/terminals/:terminalId/input", async (request) => {
  const { hostId, terminalId } = request.params as Any;
  const body = z.object({ text: z.string().max(100_000).optional(), keys: z.string().max(200).optional() }).parse(request.body);
  const terminal = manager.api(hostId).terminals.ref(terminalId);
  if (body.text) terminal.write(body.text);
  if (body.keys) terminal.sendKeys([body.keys] as any);
  return { ok: true };
});
app.delete("/api/hosts/:hostId/terminals/:terminalId", async (request) => {
  const { hostId, terminalId } = request.params as Any;
  await manager.api(hostId).terminals.ref(terminalId).kill();
  return { ok: true };
});

// ---- live updates ------------------------------------------------------------
app.get("/api/ws", { websocket: true }, (socket) => {
  const send = (message: unknown) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };
  send({ t: "state", hosts: manager.hosts(), agents: manager.agents(), workspaces: manager.workspaces(), boards: boards.get() });

  const forward: Array<[string, (payload: unknown) => void]> = [
    ["host", (host) => send({ t: "host", host })],
    ["boards", (value) => send({ t: "boards", boards: value })],
    ["host_rm", (payload) => send({ t: "host_rm", ...(payload as Any) })],
    ["agents", (payload) => send({ t: "agents", ...(payload as Any) })],
    ["agent", (agent) => send({ t: "agent", agent })],
    ["agent_rm", (payload) => send({ t: "agent_rm", ...(payload as Any) })],
    ["workspaces", (payload) => send({ t: "workspaces", ...(payload as Any) })],
  ];
  for (const [event, handler] of forward) manager.on(event, handler);

  const watches = new Map<string, () => void>();
  socket.on("message", (raw: Buffer) => {
    let message: Any;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const key = `${message.hostId}:${message.agentId}`;
    if (message.t === "watch" && !watches.has(key)) {
      try {
        watches.set(
          key,
          manager.watchTimeline(message.hostId, message.agentId, (raw: unknown) => {
            const update = raw as Any;
            
            send({ t: "tl", hostId: message.hostId, agentId: message.agentId, event: update.event, seq: update.seq, epoch: update.epoch, timestamp: update.timestamp });
          }),
        );
      } catch (error) {
        send({ t: "tl_error", hostId: message.hostId, agentId: message.agentId, error: (error as Error).message });
      }
    } else if (message.t === "unwatch") {
      watches.get(key)?.();
      watches.delete(key);
    } else if (message.t === "ping") {
      send({ t: "pong" });
    }
  });
  socket.on("close", () => {
    for (const [event, handler] of forward) manager.off(event, handler);
    for (const release of watches.values()) release();
    watches.clear();
  });
});

// ---- web app -----------------------------------------------------------------
if (existsSync(config.webDir)) {
  await app.register(fastifyStatic, {
    root: config.webDir,
    wildcard: false,
    // The page and the service worker must always be fresh; hashed assets can be cached for good.
    setHeaders: (res, file) => {
      if (/\.(html|webmanifest)$|sw\.js$/.test(file)) res.header("cache-control", "no-cache");
      else if (/[\\/]assets[\\/]/.test(file)) res.header("cache-control", "public, max-age=31536000, immutable");
    },
    cacheControl: false,
  });
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
    return reply.sendFile("index.html");
  });
}

await boards.load();
manager.held.load(await storage.get("held"));
manager.on("held", (items) => void storage.set("held", items).catch(() => {}));
manager.turns.load(await storage.get("turns"));
manager.on("turns", (items) => void storage.set("turns", items).catch(() => {}));
await manager.start();
await notifier.start(manager);
await autoApprover.start();
if (backupTargets.dir || backupTargets.s3) scheduleBackups(backupNow, (msg, extra) => app.log.warn(extra ?? {}, msg));
await app.listen({ host: config.host, port: config.port });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    await manager.stop();
    await storage.close();
    process.exit(0);
  });
}
