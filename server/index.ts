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
import { openStorage, type Storage } from "./storage.js";
import { registerReadyzRoute } from "./health.js";
import { createShutdown, createShutdownSignalHandler } from "./lifecycle.js";
import { registerOriginPolicy } from "./origin.js";
import { metricsRoutes } from "./routes/metrics.js";
import { reconcileHostMetrics, trackHostMetrics, forgetHostMetrics } from "./hostMetrics.js";
import { registerApiAuth, registerHttpMetrics, registerSecurityHeaders, requestIdOf } from "./http.js";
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
import { HubSettingsStore } from "./settings.js";
import { bindHostStatePersistence, RestoreGate } from "./restore.js";
import { closeFastifyWithGrace } from "./shutdown.js";
import { BrowserHosts, browserHostConfig, browserHostProblem } from "./browserHost.js";

type Any = Record<string, any>;

const app = Fastify({
  logger: { level: process.env.LOG_LEVEL ?? "info" },
  trustProxy: config.trustProxy,
  bodyLimit: 8 * 1024 * 1024,
  // Shutdown must be bounded even if a WebSocket, upload or terminal stays open; this drops
  // connections abruptly instead of draining them, so clients simply reconnect.
  forceCloseConnections: true,
  genReqId: (request) => requestIdOf(request.headers["x-request-id"]),
});

function describeUnknown(value: unknown): string {
  try {
    if (value instanceof Error) return value.stack || value.message || value.name;
    if (typeof value === "string") return value;
    if (typeof value === "bigint" || typeof value === "symbol") return value.toString();
    return String(value);
  } catch {
    return "unprintable value";
  }
}

function safeLog(level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>): void {
  try {
    if (level === "error") app.log.error(extra ?? {}, message);
    else if (level === "warn") app.log.warn(extra ?? {}, message);
    else app.log.info(extra ?? {}, message);
  } catch (error) {
    try {
      console.error(`[hub] ${message}`, extra ?? {}, describeUnknown(error));
    } catch {
      // Last-resort reporting failed; a broken logger must never break request/shutdown handling.
    }
  }
}

let storageRef: Storage | null = null;
let managerRef: HostManager | null = null;
let auditRef: AuditLog | null = null;
let browserHostsRef: BrowserHosts | null = null;
let localUsageRef: LocalUsage | null = null;
let notifierRef: Notifier | null = null;
let automationRef: Automation | null = null;
let controllerRef: FavoritesController | null = null;
let timelineCacheRef: TimelineCache | null = null;
let autoApproverRef: AutoApprover | null = null;
let authRef: TokenAuth | null = null;
let versionsRef: VersionWatcher | null = null;

const shutdown = createShutdown({
  steps: [
    { name: "versions", run: () => versionsRef?.stop() },
    { name: "http", run: () => closeFastifyWithGrace(app) },
    { name: "local-usage", run: () => localUsageRef?.stop() },
    { name: "notifier", run: () => notifierRef?.stop() },
    { name: "automation", run: () => automationRef?.stop() },
    { name: "controller", run: () => controllerRef?.stop() },
    { name: "timeline-cache", run: () => timelineCacheRef?.stop() },
    { name: "auto-approve", run: () => autoApproverRef?.stop() },
    { name: "auth", run: () => authRef?.stop() },
    { name: "hosts", run: () => managerRef?.stop() },
    { name: "browser", run: () => browserHostsRef?.close() },
    { name: "host-metrics", run: () => reconcileHostMetrics([]) },
    { name: "audit", run: () => auditRef?.flushStrict() },
    { name: "storage", run: () => storageRef?.close() },
  ],
  timeoutMs: config.shutdownTimeoutMs,
  exit: (code) => process.exit(code),
  log: (message, extra) => safeLog("warn", message, extra),
});

const handleSignal = createShutdownSignalHandler(shutdown, {
  log: (message, extra) => safeLog("warn", message, extra),
  timeoutMs: config.shutdownTimeoutMs,
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => handleSignal(signal));
}

const reportFatal = (kind: "unhandledRejection" | "uncaughtException", value: unknown): void => {
  try {
    safeLog("error", kind === "unhandledRejection" ? "unhandled rejection" : "uncaught exception", { error: describeUnknown(value) });
    void shutdown(kind, 1);
  } catch (error) {
    try {
      console.error(`[hub] fatal handler failed for ${kind}: ${describeUnknown(error)}`);
    } catch {
      // Nothing else can safely be done.
    }
    try {
      process.exitCode = 1;
    } catch {
      // Last-resort exit-code write failed.
    }
  }
};
process.on("unhandledRejection", (reason) => reportFatal("unhandledRejection", reason));
process.on("uncaughtException", (error) => reportFatal("uncaughtException", error));

try {
  const storage = await openStorage({
    databaseUrl: config.databaseUrl,
    oracle: config.oracle,
    dataDir: config.dataDir,
    encryptionKey: config.encryptionKey,
    oracleKeepAliveMs: Number(process.env.HUB_ORACLE_KEEPALIVE_HOURS ?? 6) * 3_600_000,
    log: (msg, extra) => app.log.warn(extra ?? {}, msg),
  });
  storageRef = storage;
  app.log.info({ storage: storage.kind, encrypted: Boolean(config.encryptionKey) }, "storage ready");
  const restoreGate = new RestoreGate();
  const warn = (msg: string, extra?: object) => app.log.warn(extra ?? {}, msg);
  const audit = new AuditLog(storage, (msg, extra) => app.log.warn(extra ?? {}, msg));
  auditRef = audit;
  await audit.load();
  const browserConfig = browserHostConfig();
  const browserHosts = browserConfig.enabled ? new BrowserHosts(browserConfig) : null;
  browserHostsRef = browserHosts;
  if (browserHosts) app.log.info({ problem: browserHostProblem(browserConfig) }, "hub browser host on");
  const manager = new HostManager(new HostStore(storage, restoreGate, warn), restoreGate, browserHosts);
  managerRef = manager;
  if (browserHosts) browserHosts.follow(manager);
  manager.on("host", (host: Any) => trackHostMetrics(host));
  manager.on("host_rm", (payload: Any) => forgetHostMetrics(String(payload.hostId ?? "")));
  const boards = new BoardStore(storage, restoreGate, warn);
  const thumbs = new ThumbStore(storage, 300, restoreGate, warn);

  const localUsage = new LocalUsage(() => manager.hosts(), (id) => manager.connection(id));
  localUsageRef = localUsage;
  localUsage.start();
  const autoApprover = new AutoApprover(storage, manager, boards, (msg, extra) => app.log.warn(extra ?? {}, msg), { gate: restoreGate }, audit);
  autoApproverRef = autoApprover;
  const notifier = new Notifier(
    storage,
    (hostId) => manager.hosts().find((h) => h.id === hostId)?.label ?? hostId,
    (msg, extra) => app.log.warn(extra ?? {}, msg),
    restoreGate,
  );
  notifierRef = notifier;
  const settings = new HubSettingsStore(
    storage,
    (value) => notifier.setFilter((kind) => value.notify[kind]),
    restoreGate,
    (msg, extra) => app.log.warn(extra ?? {}, msg),
  );
  await settings.load();
  /** Boards changes go to every browser through the same event bus as host updates. */
  const publishBoards = () => manager.emit("boards", boards.get());

  const { auth, generated, file: tokenFile } = await TokenAuth.create({
    token: config.token,
    dataDir: config.dataDir,
    storage,
    sessionDays: config.sessionDays,
  });
  authRef = auth;
  await auth.loadAccount(storage);
  if (generated) {
    // Printed once, on the start that created it. Afterwards read it from the file.
    console.log(`\n  Paseo Agent Hub access token (saved to ${tokenFile}):\n\n    ${generated}\n`);
  } else if (tokenFile) {
    app.log.info({ tokenFile }, "access token loaded from file");
  }

  // Register WebSocket support before the request hooks so rejected upgrades are still marked
  // as WebSocket requests and have their raw upgrade socket cleaned up by the plugin's onResponse hook.
  await app.register(fastifyWebsocket, { options: { maxPayload: 4 * 1024 * 1024 } });

  // Security headers, same-origin/origin policy, /api auth and HTTP response metrics are shared helpers.
  registerSecurityHeaders(app);
  // Cross-site browser requests (including WebSocket upgrades) are refused even if a cookie would be sent.
  registerOriginPolicy(app, config.publicUrl);
  registerApiAuth(app, auth);

  // Mutating HTTP requests wait while a restore owns storage; their service calls are also gated.
  app.addHook("onRequest", async (request) => {
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS") return;
    if (request.url.split("?")[0] === "/api/backup/restore") return;
    await restoreGate.waitUntilOpen();
  });

  app.setErrorHandler((error: Any, request, reply) => {
    if (error instanceof z.ZodError) {
      void reply.code(400).send({ error: error.issues[0]?.message ?? "잘못된 요청입니다.", code: "invalid_request", detail: null });
      return;
    }
    const status = error.statusCode ?? (error.code === "invalid_connection" ? 400 : 500);
    // A host that is not connected (the hub just started, or a PC is off) is expected, not an error.
    if (status === 503) request.log.warn({ message: error.message }, "service unavailable");
    else if (status >= 500) request.log.error(error);
    void reply.code(status).send({ error: error.message ?? String(error), code: error.code ?? null, detail: error.detail ?? null });
  });

  registerHttpMetrics(app);

  // Timelines and the state are JSON that shrinks 5-10x; compress anything over 1 KB.
  await app.register(fastifyCompress, { global: true, threshold: 1024, encodings: ["br", "gzip"], brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } } });

  app.get("/healthz", async () => ({ ok: true, storage: storage.kind, keepAlive: (storage as Any).lastKeepAlive ?? null, timelineCache: timelineCache?.stats() }));
  await registerReadyzRoute(app, { storage, log: (message, extra) => app.log.warn(extra ?? {}, message) });
  await metricsRoutes(app);
  // 로그인, 계정, 패스키, 로그인한 기기 (public ones are listed in PUBLIC_API in server/http.ts).
  await authRoutes(app, { auth, storage, audit });

  // ---- routes, by area (server/routes/) ------------------------------------
  const records = new RecordStore(storage, (kind) => manager.emit("records", { kind }), restoreGate, warn);
  await records.load();
  const controller = new FavoritesController(manager, boards, () => manager.emit("controller", controller.state()), storage, records, restoreGate, warn, audit);
  controllerRef = controller;
  await controller.load();
  controller.start();
  const timelineCache = new TimelineCache(manager, boards);
  timelineCacheRef = timelineCache;
  timelineCache.start();
  const automation = new Automation(
    storage,
    manager,
    {
      usage: async () => {
        const online = manager.hosts().filter((h) => h.status === "online");
        const paseo = await Promise.all(online.map(async (h) => ({ label: h.label, providers: await manager.connection(h.id).providerUsage(false).catch(() => []) })));
        const local = await Promise.all(online.map((h) => localUsage.get(h.id, h.label, false)));
        return [...paseo, ...local] as any;
      },
      push: (p) => notifier.send(p),
      onChange: () => manager.emit("automation", automation.get()),
      log: (msg, extra) => app.log.warn(extra ?? {}, msg),
    },
    restoreGate,
  );
  automationRef = automation;
  await automation.load();
  automation.start();
  const ctx: Ctx = { manager, boards, thumbs, uploads: new UploadRegistry(), storage, localUsage, autoApprover, notifier, publishBoards, auth, controller, records, timelineCache, automation, settings, audit, gate: restoreGate };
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
  manager.turns.load(await storage.get("turns"));
  bindHostStatePersistence(manager, storage, restoreGate);
  await manager.start();
  reconcileHostMetrics(manager.hosts());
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
  versionsRef = versions;
  await versions.start();
  await app.listen({ host: config.host, port: config.port });
} catch (error) {
  safeLog("error", "startup failed", { error: describeUnknown(error) });
  await shutdown("startup", 1);
  throw error;
}
