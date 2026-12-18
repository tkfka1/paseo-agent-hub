import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { TokenAuth } from "./auth.js";
import { metrics } from "./metrics.js";
import { requestHostOf } from "./origin.js";

/** Public routes: static files, the login/session endpoints, health probes and versions. Everything else under /api needs auth. */
export const PUBLIC_API = new Set(["/api/session", "/api/login", "/api/logout", "/api/version", "/api/passkeys/login/options", "/api/passkeys/login"]);

/** Uses a bounded, shell-safe inbound x-request-id for correlation, otherwise a fresh UUID. */
export function requestIdOf(inbound: unknown): string {
  return typeof inbound === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(inbound) ? inbound : randomUUID();
}

/** Security headers for every response, including routes with their own CSP (the PDF view). */
export function registerSecurityHeaders(app: FastifyInstance): void {
  app.addHook("onSend", async (request, reply, payload) => {
    // A route that set its own policy (the PDF view) keeps it, as do route-specific frame/type
    // headers such as X-Frame-Options: SAMEORIGIN. Everything else is applied to every response.
    if (!reply.hasHeader("x-content-type-options")) reply.header("x-content-type-options", "nosniff");
    if (!reply.hasHeader("x-frame-options")) reply.header("x-frame-options", "DENY");
    if (!reply.hasHeader("referrer-policy")) reply.header("referrer-policy", "no-referrer");
    reply.header("x-request-id", String(request.id));
    if (!reply.hasHeader("permissions-policy")) reply.header("permissions-policy", "camera=(), microphone=(self), geolocation=()");
    if (reply.hasHeader("content-security-policy")) return payload;
    // request.host is trust-proxy aware (X-Forwarded-Host only from trusted peers, last entry).
    const host = requestHostOf(request).trim();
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
    return payload;
  });
}

/** Requires a session cookie or Bearer token for every /api route except PUBLIC_API. */
export function registerApiAuth(app: FastifyInstance, auth: TokenAuth, publicApi: ReadonlySet<string> = PUBLIC_API): void {
  app.addHook("onRequest", async (request, reply) => {
    const url = request.url.split("?")[0];
    if (!url.startsWith("/api/") || publicApi.has(url)) return;
    if (auth.isAuthorized(request.headers)) {
      auth.seen(auth.sessionOf(request.headers), request.headers["user-agent"], request.ip);
      return;
    }
    return reply.code(401).send({ error: "로그인이 필요합니다.", code: "unauthorized", detail: null });
  });
}

/** Counts completed HTTP responses. Route patterns (not raw URLs) keep label cardinality bounded. */
export function registerHttpMetrics(app: FastifyInstance): void {
  app.addHook("onResponse", async (request, reply) => {
    const route = String((request as { routeOptions?: { url?: string } }).routeOptions?.url ?? "unmatched");
    const method = request.method;
    metrics.httpRequests.inc({ method, route, status: String(reply.statusCode) });
    metrics.httpDuration.observe(reply.elapsedTime / 1000, { method, route });
  });
}
