import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { AttemptLimiter, SESSION_COOKIE, accountProblem, type TokenAuth } from "../auth.js";
import { actorOf, recordAudit, type AuditLog } from "../audit.js";
import { config } from "../config.js";
import { Passkeys, relyingParty } from "../passkeys.js";
import type { Storage } from "../storage.js";

/** The session cookie: HttpOnly, SameSite=Lax, Secure over https. An empty value with 0 deletes it. */
function sessionCookie(request: { protocol: string }, value: string, maxAge: number): string {
  const secure = request.protocol === "https" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/**
 * Routes: 로그인 (아이디·비밀번호 or the access token), 패스키, 계정, 로그인한 기기, 로그아웃.
 * Registered before the session check's other routes; which of these are public is in index.ts PUBLIC_API.
 */
export async function authRoutes(app: FastifyInstance, { auth, storage, audit }: { auth: TokenAuth; storage: Storage; audit: AuditLog }): Promise<void> {
  // 10 sign-in attempts a minute per address (password, token, passkey, and checking the current password).
  const loginLimiter = new AttemptLimiter(10, 60_000);
  /** Signs this browser in: a new session cookie, noted in 로그인한 기기. */
  const signIn = (request: FastifyRequest, reply: FastifyReply) => {
    const session = auth.issueSession({ ua: request.headers["user-agent"], ip: request.ip });
    void reply.header("set-cookie", sessionCookie(request, session.value, session.maxAgeSeconds));
  };
  // Passkeys: bound to HUB_PUBLIC_URL (or a localhost address the browser used).
  const passkeys = new Passkeys(storage);
  await passkeys.load();
  const rpOf = (request: FastifyRequest) => relyingParty(config.publicUrl, typeof request.headers.origin === "string" ? request.headers.origin : undefined);
  const noRp = (reply: FastifyReply) => reply.code(400).send({ error: "이 주소에서는 패스키를 쓸 수 없습니다 (HUB_PUBLIC_URL 설정 필요).", code: "no_rp", detail: null });
  const tooMany = (reply: FastifyReply) => reply.code(429).send({ error: "시도가 너무 많습니다. 잠시 후 다시 해보세요.", code: "rate_limited", detail: null });

  app.get("/api/session", async (request) => {
    const authenticated = auth.isAuthorized(request.headers);
    return { authenticated, account: auth.hasAccount(), passkeys: passkeys.count() > 0, ...(authenticated ? { username: auth.accountName() } : {}) };
  });
  app.post("/api/login", async (request, reply) => {
    if (!loginLimiter.allow(request.ip)) {
      return tooMany(reply);
    }
    // 아이디·비밀번호, or the access token (scripts, and the way back in when the password is lost).
    const body = z
      .union([z.object({ username: z.string().max(80), password: z.string().max(200) }), z.object({ token: z.string().max(512) })])
      .parse(request.body);
    const ok = "token" in body ? auth.checkToken(body.token) : await auth.checkPassword(body.username, body.password);
    if (!ok) {
      request.log.warn({ ip: request.ip, by: "token" in body ? "token" : "password" }, "login failed");
      recordAudit(audit, { action: "auth.login_failed", actor: "token" in body ? "token" : "password", ip: request.ip });
      return "token" in body
        ? reply.code(401).send({ error: "토큰이 맞지 않습니다.", code: "invalid_token", detail: null })
        : reply.code(401).send({ error: "아이디 또는 비밀번호가 맞지 않습니다.", code: "invalid_login", detail: null });
    }
    signIn(request, reply);
    recordAudit(audit, { action: "auth.login", actor: "token" in body ? "token" : "password", ip: request.ip });
    return { authenticated: true };
  });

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
    recordAudit(audit, { action: "passkey.added", actor: actorOf(request, auth), ip: request.ip, detail: { name: key.name } });
    return { ok: true, passkey: { id: key.id, name: key.name } };
  });
  app.delete("/api/passkeys/:id", async (request) => {
    const ok = await passkeys.remove((request.params as Record<string, string>).id);
    if (ok) recordAudit(audit, { action: "passkey.removed", actor: actorOf(request, auth), ip: request.ip });
    return { ok };
  });
  app.post("/api/passkeys/login/options", async (request, reply) => {
    if (!loginLimiter.allow(request.ip)) return tooMany(reply);
    const rp = rpOf(request);
    if (!rp) return noRp(reply);
    return passkeys.authenticationOptions(rp);
  });
  app.post("/api/passkeys/login", async (request, reply) => {
    if (!loginLimiter.allow(request.ip)) return tooMany(reply);
    const rp = rpOf(request);
    if (!rp) return noRp(reply);
    const body = z.object({ response: z.record(z.string(), z.unknown()) }).parse(request.body);
    if (!(await passkeys.authenticate(rp, body.response as never))) {
      request.log.warn({ ip: request.ip }, "passkey login failed");
      recordAudit(audit, { action: "auth.passkey_login_failed", actor: "passkey", ip: request.ip });
      return reply.code(401).send({ error: "패스키로 들어가지 못했습니다.", code: "invalid_passkey", detail: null });
    }
    signIn(request, reply);
    recordAudit(audit, { action: "auth.passkey_login", actor: "passkey", ip: request.ip });
    return { authenticated: true };
  });

  /** Sets or changes 아이디·비밀번호 (signed in). A change needs the current password; this browser stays in. */
  app.put("/api/account", async (request, reply) => {
    const body = z.object({ username: z.string().max(80), password: z.string().max(200), current: z.string().max(200).optional() }).parse(request.body);
    const problem = accountProblem(body.username.trim(), body.password);
    if (problem) return reply.code(400).send({ error: problem, code: "weak", detail: null });
    if (auth.hasAccount()) {
      if (!loginLimiter.allow(request.ip)) return tooMany(reply);
      if (!(await auth.checkPassword(auth.accountName(), body.current ?? ""))) return reply.code(403).send({ error: "지금 비밀번호가 맞지 않습니다.", code: "wrong_current", detail: null });
    }
    await auth.setAccount(body.username, body.password);
    request.log.warn({ ip: request.ip, username: body.username.trim() }, "login account changed");
    recordAudit(audit, { action: "account.changed", actor: actorOf(request, auth), ip: request.ip, detail: { username: body.username.trim() } });
    signIn(request, reply);
    return { ok: true, username: auth.accountName() };
  });
  /** 다른 기기 모두 로그아웃 (signed in): every other browser has to sign in again; this one stays in. */
  app.post("/api/sessions/revoke", async (request, reply) => {
    await auth.signOutEverywhere();
    request.log.warn({ ip: request.ip }, "signed out every other session");
    recordAudit(audit, { action: "sessions.revoke_all", actor: actorOf(request, auth), ip: request.ip });
    signIn(request, reply);
    return { ok: true };
  });
  /** 로그인한 기기: list, and sign one out. */
  app.get("/api/sessions", async (request) => ({ devices: auth.listDevices(auth.sessionOf(request.headers)) }));
  app.delete("/api/sessions/:id", async (request, reply) => {
    const id = (request.params as Record<string, string>).id;
    const mine = auth.listDevices(auth.sessionOf(request.headers)).find((d) => d.current)?.id;
    if (id === mine) return reply.code(400).send({ error: "이 기기는 로그아웃 버튼으로 나가세요.", code: "current_session", detail: null });
    const ok = await auth.revokeDevice(id);
    if (ok) {
      request.log.warn({ ip: request.ip }, "signed out one device");
      recordAudit(audit, { action: "sessions.revoke_one", actor: actorOf(request, auth), ip: request.ip });
    }
    return { ok };
  });
  app.post("/api/logout", async (request, reply) => {
    const revoked = await auth.endSession(auth.sessionOf(request.headers));
    if (revoked) recordAudit(audit, { action: "auth.logout", actor: actorOf(request, auth), ip: request.ip });
    void reply.header("set-cookie", sessionCookie(request, "", 0));
    return { authenticated: false };
  });
}
