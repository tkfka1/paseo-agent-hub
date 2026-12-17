import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import fastifyCompress from "@fastify/compress";
import zlib from "node:zlib";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { TokenAuth } from "./auth.js";
import { config } from "./config.js";
import { HostManager } from "./hostManager.js";
import { BoardStore } from "./boards.js";
import { LocalUsage } from "./localusage.js";
import { AutoApprover } from "./autoapprove.js";
import { AuditLog } from "./audit.js";
import { Notifier } from "./notify.js";
import { ThumbStore } from "./thumbs.js";
import { openStorage } from "./storage.js";
import { readiness } from "./health.js";
import { createShutdown } from "./lifecycle.js";
import { isAllowedOrigin } from "./origin.js";
import { metrics } from "./metrics.js";
import { metricsRoutes } from "./routes/metrics.js";
import { HostStore } from "./store.js";
import { authRoutes } from "./routes/auth.js";
import { hostsRoutes } from "./routes/hosts.js";
import { autoapproveRoutes } from "./routes/autoapprove.js";
import { backupRoutes } from "./routes/backup.js";
import { pushRoutes } from "./routes/push.js";
import { boardsRoutes } from "./routes/boards.js";
import { agentsRoutes } from "./routes/agents.js";
import { uploadsRoutes } from "./routes/uploads.js";
import { toolsRoutes } from "./routes/tools.js";
import { UploadRegistry } from "./uploads.js";
import { settingsRoutes } from "./routes/settings.js";
import { filesRoutes } from "./routes/files.js";
import { terminalsRoutes } from "./routes/terminals.js";
import { patchnotesRoutes } from "./routes/patchnotes.js";
import { paseoNotes } from "./patchnotes.js";
import { VersionWatcher } from "./versions.js";
import { liveRoutes } from "./routes/live.js";
import type { Ctx } from "./routes/ctx.js";
import { FavoritesController } from "./controller.js";
import { TimelineCache } from "./timelineCache.js";
import { Automation } from "./automation.js";
import { RecordStore } from "./records.js";
import { recordsRoutes } from "./routes/records.js";
import { automationRoutes } from "./routes/automation.js";
import { auditRoutes } from "./routes/audit.js";

type Any = Record<string, any>;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: config.trustProxy as any, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });
const storage = await openStorage({
  databaseUrl: config.databaseUrl,
  oracle: config.oracle,
  dataDir: config.dataDir,
  encryptionKey: config.encryptionKey,
  oracleKeepAliveMs: Number(process.env.HUB_ORACLE_KEEPALIVE_HOURS ?? 6) * 3_600_000,
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});
app.log.info({ storage: storage.kind, encrypted: Boolean(config.encryptionKey) }, "storage ready");
const manager = new HostManager(new HostStore(storage));
const audit = new AuditLog(storage, (msg, extra) => app.log.warn(extra ?? {}, msg));
await audit.load();
const lastHostDrops = new Map<string, number>();
manager.on("host", (host: Any) => {
  const id = String(host.id ?? "");
  if (!id) return;
  metrics.hostOnline.set(host.status === "online" ? 1 : 0, { host: id });
  const drops = Number(host.health?.drops ?? 0);
  const previous = lastHostDrops.get(id) ?? 0;
  if (drops > previous) metrics.hostDrops.inc({ host: id }, drops - previous);
  lastHostDrops.set(id, drops);
});
manager.on("host_rm", (payload: Any) => {
  const id = String(payload.hostId ?? "");
  if (!id) return;
  metrics.hostOnline.set(0, { host: id });
  lastHostDrops.delete(id);
});
const boards = new BoardStore(storage);
const thumbs = new ThumbStore(storage);

const localUsage = new LocalUsage(() => manager.hosts(), (id) => manager.connection(id));
localUsage.start();
const autoApprover = new AutoApprover(storage, manager, boards, (msg, extra) => app.log.warn(extra ?? {}, msg), audit);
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
await auth.loadAccount(storage);
if (generated) {
  // Printed once, on the start that created it. Afterwards read it from the file.
  console.log(`\n  Paseo Agent Hub access token (saved to ${tokenFile}):\n\n    ${generated}\n`);
} else if (tokenFile) {
  app.log.info({ tokenFile }, "access token loaded from file");
}

/** Static files and the login endpoint are public; everything else under /api needs a session. */
const PUBLIC_API = new Set(["/api/session", "/api/login", "/api/logout", "/api/version", "/api/passkeys/login/options", "/api/passkeys/login"]);
// Security headers for every response. The UI is one bundled script and its own styles, talks only to
// this origin (HTTP and WebSocket), shows images from here or data:/blob: URLs, and is never framed.
app.addHook("onSend", async (request, reply, payload) => {
  const host = String(request.headers["x-forwarded-host"] ?? request.headers.host ?? "").split(",")[0].trim();
  const ws = /^[\w.:[\]-]+$/.test(host) ? ` wss://${host} ws://${host}` : "";
  // A route that set its own policy (the PDF view) keeps it.
  if (reply.getHeader("content-security-policy")) return payload;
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
  reply.header("x-request-id", request.id);
  // Microphone for 말로 입력 on this site only (no other origin, no frames from elsewhere).
  reply.header("permissions-policy", "camera=(), microphone=(self), geolocation=()");
  return payload;
});

app.addHook("onRequest", async (request, reply) => {
  // Cross-site browser requests (including WebSocket upgrades) are refused even if a cookie would be sent.
  if (!isAllowedOrigin(request.headers, config.publicUrl)) {
    return reply.code(403).send({ error: "허용되지 않은 출처입니다.", code: "bad_origin", detail: null });
  }
  const url = request.url.split("?")[0];
  if (!url.startsWith("/api/") || PUBLIC_API.has(url)) return;
  if (auth.isAuthorized(request.headers)) {
    auth.seen(auth.sessionOf(request.headers), request.headers["user-agent"], request.ip);
    return;
  }
  return reply.code(401).send({ error: "로그인이 필요합니다.", code: "unauthorized", detail: null });
});

app.setErrorHandler((error: Any, request, reply) => {
  if (error instanceof z.ZodError) {
    void reply.code(400).send({ error: error.issues[0]?.message ?? "잘못된 요청입니다.", code: "invalid_request", detail: null });
    return;
  }
  const status = error.statusCode ?? (error.code === "invalid_connection" ? 400 : 500);
  if (status >= 500) request.log.error(error);
  void reply.code(status).send({ error: error.message ?? String(error), code: error.code ?? null, detail: error.detail ?? null });
});

// HTTP metrics: route patterns (not raw URLs) keep label cardinality bounded.
app.addHook("onResponse", async (request, reply) => {
  const route = String((request as Any).routeOptions?.url ?? "unmatched");
  const method = request.method;
  metrics.httpRequests.inc({ method, route, status: String(reply.statusCode) });
  metrics.httpDuration.observe(reply.elapsedTime / 1000, { method, route });
});

// Timelines and the state are JSON that shrinks 5-10x; compress anything over 1 KB.
await app.register(fastifyCompress, { global: true, threshold: 1024, encodings: ["br", "gzip"], brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } } });
await app.register(fastifyWebsocket, { options: { maxPayload: 4 * 1024 * 1024 } });

app.get("/healthz", async () => ({ ok: true, storage: storage.kind, keepAlive: (storage as Any).lastKeepAlive ?? null, timelineCache: timelineCache?.stats() }));
app.get("/readyz", async (_request, reply) => {
  const result = await readiness(storage);
  return reply.code(result.ok ? 200 : 503).send(result);
});
await metricsRoutes(app);
// 로그인, 계정, 패스키, 로그인한 기기 (public ones are listed in PUBLIC_API above).
await authRoutes(app, { auth, storage, audit });

// ---- routes, by area (server/routes/) ------------------------------------
const records = new RecordStore(storage, (kind) => manager.emit("records", { kind }));
await records.load();
const controller = new FavoritesController(manager, boards, () => manager.emit("controller", controller.state()), storage, records);
await controller.load();
controller.start();
const timelineCache = new TimelineCache(manager, boards);
timelineCache.start();
const automation = new Automation(storage, manager, {
  usage: async () => {
    const online = manager.hosts().filter((h) => h.status === "online");
    const paseo = await Promise.all(online.map(async (h) => ({ label: h.label, providers: await manager.connection(h.id).providerUsage(false).catch(() => []) })));
    const local = await Promise.all(online.map((h) => localUsage.get(h.id, h.label, false)));
    return [...paseo, ...local] as any;
  },
  push: (p) => notifier.send(p),
  onChange: () => manager.emit("automation", automation.get()),
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});
await automation.load();
automation.start();
const ctx: Ctx = { manager, boards, thumbs, uploads: new UploadRegistry(), storage, localUsage, autoApprover, notifier, publishBoards, auth, controller, records, timelineCache, automation, audit };
await hostsRoutes(app, ctx);
await autoapproveRoutes(app, ctx);
await backupRoutes(app, ctx);
await pushRoutes(app, ctx);
await boardsRoutes(app, ctx);
await agentsRoutes(app, ctx);
await uploadsRoutes(app, ctx);
await toolsRoutes(app, ctx);
await settingsRoutes(app, ctx);
await filesRoutes(app, ctx);
await terminalsRoutes(app, ctx);
await recordsRoutes(app, ctx);
await automationRoutes(app, ctx);
await auditRoutes(app, ctx);
await liveRoutes(app, ctx);
await patchnotesRoutes(app);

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
const versions = new VersionWatcher(storage, {
  hosts: () => manager.hosts(),
  connection: (id) => manager.connection(id),
  notes: () => paseoNotes(),
  send: (p) => notifier.send(p),
  enabled: () => notifier.allows("updates"),
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});
await versions.start();
await app.listen({ host: config.host, port: config.port });

const shutdown = createShutdown({
  steps: [
    { name: "versions", run: () => versions.stop() },
    { name: "http", run: () => app.close() },
    { name: "hosts", run: () => manager.stop() },
    { name: "audit", run: () => audit.flush() },
    { name: "storage", run: () => storage.close() },
  ],
  timeoutMs: Number(process.env.HUB_SHUTDOWN_TIMEOUT_MS ?? 10_000),
  exit: (code) => process.exit(code),
  log: (msg, extra) => app.log.warn(extra ?? {}, msg),
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void shutdown(signal, 0));
process.on("unhandledRejection", (reason) => {
  app.log.error({ err: reason }, "unhandled rejection");
  void shutdown("unhandledRejection", 1);
});
process.on("uncaughtException", (error) => {
  app.log.error({ err: error }, "uncaught exception");
  void shutdown("uncaughtException", 1);
});
