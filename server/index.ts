import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import fastifyCompress from "@fastify/compress";
import zlib from "node:zlib";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";
import { Passkeys, relyingParty } from "./passkeys.js";
import { FailureAlarm, AttemptLimiter, SESSION_COOKIE, TokenAuth, accountProblem } from "./auth.js";
import { config } from "./config.js";
import { HostManager } from "./hostManager.js";
import { BoardStore } from "./boards.js";
import { LocalUsage } from "./localusage.js";
import { AutoApprover } from "./autoapprove.js";
import { Notifier } from "./notify.js";
import { ThumbStore } from "./thumbs.js";
import { openStorage } from "./storage.js";
import { HostStore } from "./store.js";
import { hostsRoutes } from "./routes/hosts.js";
import { autoapproveRoutes } from "./routes/autoapprove.js";
import { backupRoutes } from "./routes/backup.js";
import { pushRoutes } from "./routes/push.js";
import { boardsRoutes } from "./routes/boards.js";
import { agentsRoutes } from "./routes/agents.js";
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

type Any = Record<string, any>;

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: config.trustProxy as any, bodyLimit: 8 * 1024 * 1024 });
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
await auth.loadAccount(storage);
if (generated) {
  // Printed once, on the start that created it. Afterwards read it from the file.
  console.log(`\n  Paseo Agent Hub access token (saved to ${tokenFile}):\n\n    ${generated}\n`);
} else if (tokenFile) {
  app.log.info({ tokenFile }, "access token loaded from file");
}
const loginLimiter = new AttemptLimiter(10, 60_000);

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
  // Microphone for 말로 입력 on this site only (no other origin, no frames from elsewhere).
  reply.header("permissions-policy", "camera=(), microphone=(self), geolocation=()");
  return payload;
});

app.addHook("onRequest", async (request, reply) => {
  const url = request.url.split("?")[0];
  if (!url.startsWith("/api/") || PUBLIC_API.has(url)) return;
  if (auth.isAuthorized(request.headers)) {
    auth.seen(auth.sessionOf(request.headers), request.headers["user-agent"], request.ip);
    return;
  }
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

// Timelines and the state are JSON that shrinks 5-10x; compress anything over 1 KB.
await app.register(fastifyCompress, { global: true, threshold: 1024, encodings: ["br", "gzip"], brotliOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } } });
await app.register(fastifyWebsocket, { options: { maxPayload: 4 * 1024 * 1024 } });

app.get("/healthz", async () => ({ ok: true, storage: storage.kind, keepAlive: (storage as Any).lastKeepAlive ?? null, timelineCache: timelineCache?.stats() }));
app.get("/api/session", async (request) => {
  const authenticated = auth.isAuthorized(request.headers);
  return { authenticated, account: auth.hasAccount(), passkeys: passkeys.count() > 0, ...(authenticated ? { username: auth.accountName() } : {}) };
});
// Repeated failed sign-ins: one push (to every subscribed device), then quiet for 30 minutes.
let lastFailure = { ip: "", by: "" };
const failureAlarm = new FailureAlarm((count) => {
  app.log.warn({ count, ...lastFailure }, "repeated login failures");
  void notifier.send({ title: "로그인 실패가 이어집니다", body: `10분 안에 ${count}번 실패 · 마지막: ${lastFailure.by}, ${lastFailure.ip}`, url: "./#/settings", tag: "login-failed" }).catch(() => {});
});
app.post("/api/login", async (request, reply) => {
  if (!loginLimiter.allow(request.ip)) {
    return reply.code(429).send({ error: "시도가 너무 많습니다. 잠시 후 다시 해보세요.", code: "rate_limited", detail: null });
  }
  // 아이디·비밀번호, or the access token (scripts, and the way back in when the password is lost).
  const body = z
    .union([z.object({ username: z.string().max(80), password: z.string().max(200) }), z.object({ token: z.string().max(512) })])
    .parse(request.body);
  const ok = "token" in body ? auth.checkToken(body.token) : await auth.checkPassword(body.username, body.password);
  if (!ok) {
    request.log.warn({ ip: request.ip, by: "token" in body ? "token" : "password" }, "login failed");
    lastFailure = { ip: request.ip, by: "token" in body ? "토큰" : "비밀번호" };
    failureAlarm.failed();
    return "token" in body
      ? reply.code(401).send({ error: "토큰이 맞지 않습니다.", code: "invalid_token", detail: null })
      : reply.code(401).send({ error: "아이디 또는 비밀번호가 맞지 않습니다.", code: "invalid_login", detail: null });
  }
  const session = auth.issueSession({ ua: request.headers["user-agent"], ip: request.ip });
  void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  return { authenticated: true };
});
// ---- passkeys ------------------------------------------------------------
const passkeys = new Passkeys(storage);
await passkeys.load();
const rpOf = (request: FastifyRequest) => relyingParty(config.publicUrl, typeof request.headers.origin === "string" ? request.headers.origin : undefined);
const noRp = (reply: FastifyReply) => reply.code(400).send({ error: "이 주소에서는 패스키를 쓸 수 없습니다 (HUB_PUBLIC_URL 설정 필요).", code: "no_rp", detail: null });
app.get("/api/passkeys", async () => ({ passkeys: passkeys.view() }));
app.post("/api/passkeys/register/options", async (request, reply) => {
  const rp = rpOf(request);
  if (!rp) return noRp(reply);
  return passkeys.registrationOptions(rp, auth.accountName() ?? "admin");
});
app.post("/api/passkeys/register", async (request, reply) => {
  const rp = rpOf(request);
  if (!rp) return noRp(reply);
  const body = z.object({ response: z.record(z.string(), z.unknown()), name: z.string().max(80).optional() }).parse(request.body);
  const key = await passkeys.register(rp, body.response as never, body.name ?? "");
  request.log.warn({ ip: request.ip, name: key.name }, "passkey added");
  return { ok: true, passkey: { id: key.id, name: key.name } };
});
app.delete("/api/passkeys/:id", async (request) => ({ ok: await passkeys.remove((request.params as Record<string, string>).id) }));
app.post("/api/passkeys/login/options", async (request, reply) => {
  if (!loginLimiter.allow(request.ip)) return reply.code(429).send({ error: "시도가 너무 많습니다. 잠시 후 다시 해보세요.", code: "rate_limited", detail: null });
  const rp = rpOf(request);
  if (!rp) return noRp(reply);
  return passkeys.authenticationOptions(rp);
});
app.post("/api/passkeys/login", async (request, reply) => {
  const rp = rpOf(request);
  if (!rp) return noRp(reply);
  const body = z.object({ response: z.record(z.string(), z.unknown()) }).parse(request.body);
  if (!(await passkeys.authenticate(rp, body.response as never))) {
    request.log.warn({ ip: request.ip }, "passkey login failed");
    lastFailure = { ip: request.ip, by: "패스키" };
    failureAlarm.failed();
    return reply.code(401).send({ error: "패스키로 들어가지 못했습니다.", code: "invalid_passkey", detail: null });
  }
  const session = auth.issueSession({ ua: request.headers["user-agent"], ip: request.ip });
  void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  return { authenticated: true };
});

/** Sets or changes 아이디·비밀번호 (signed in). A change needs the current password; this browser stays in. */
app.put("/api/account", async (request, reply) => {
  const body = z.object({ username: z.string().max(80), password: z.string().max(200), current: z.string().max(200).optional() }).parse(request.body);
  const problem = accountProblem(body.username.trim(), body.password);
  if (problem) return reply.code(400).send({ error: problem, code: "weak", detail: null });
  if (auth.hasAccount()) {
    if (!loginLimiter.allow(request.ip)) return reply.code(429).send({ error: "시도가 너무 많습니다. 잠시 후 다시 해보세요.", code: "rate_limited", detail: null });
    if (!(await auth.checkPassword(auth.accountName(), body.current ?? ""))) return reply.code(403).send({ error: "지금 비밀번호가 맞지 않습니다.", code: "wrong_current", detail: null });
  }
  await auth.setAccount(body.username, body.password);
  request.log.warn({ ip: request.ip, username: body.username.trim() }, "login account changed");
  const session = auth.issueSession({ ua: request.headers["user-agent"], ip: request.ip });
  void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  return { ok: true, username: auth.accountName() };
});
/** 다른 기기 모두 로그아웃 (signed in): every other browser has to sign in again; this one stays in. */
app.post("/api/sessions/revoke", async (request, reply) => {
  await auth.signOutEverywhere();
  request.log.warn({ ip: request.ip }, "signed out every other session");
  const session = auth.issueSession({ ua: request.headers["user-agent"], ip: request.ip });
  void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  return { ok: true };
});
/** 로그인한 기기: list, and sign one out. */
app.get("/api/sessions", async (request) => ({ devices: auth.listDevices(auth.sessionOf(request.headers)) }));
app.delete("/api/sessions/:id", async (request, reply) => {
  const id = (request.params as Record<string, string>).id;
  const mine = auth.listDevices(auth.sessionOf(request.headers)).find((d) => d.current)?.id;
  if (id === mine) return reply.code(400).send({ error: "이 기기는 로그아웃 버튼으로 나가세요.", code: "current_session", detail: null });
  const ok = await auth.revokeDevice(id);
  if (ok) request.log.warn({ ip: request.ip }, "signed out one device");
  return { ok };
});
app.post("/api/logout", async (request, reply) => {
  await auth.endSession(auth.sessionOf(request.headers));
  void reply.header("set-cookie", sessionCookie(request, "", 0));
  return { authenticated: false };
});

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
const ctx: Ctx = { manager, boards, thumbs, storage, localUsage, autoApprover, notifier, publishBoards, auth, controller, records, timelineCache, automation };
await hostsRoutes(app, ctx);
await autoapproveRoutes(app, ctx);
await backupRoutes(app, ctx);
await pushRoutes(app, ctx);
await boardsRoutes(app, ctx);
await agentsRoutes(app, ctx);
await settingsRoutes(app, ctx);
await filesRoutes(app, ctx);
await terminalsRoutes(app, ctx);
await recordsRoutes(app, ctx);
await automationRoutes(app, ctx);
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

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    versions.stop();
    await app.close();
    await manager.stop();
    await storage.close();
    process.exit(0);
  });
}
