import type { FastifyInstance } from "fastify";

type HeaderValue = string | string[] | undefined;
export type HeaderRecord = Record<string, HeaderValue>;

export interface OriginRequestContext {
  protocol: string | undefined;
  host: string | undefined;
}

function normalizeHostname(hostname: string): string | null {
  // URL already canonicalizes IPv6 brackets/compression and IPv6 is case-insensitive.
  if (hostname.startsWith("[")) return hostname.toLowerCase();
  let normalized = hostname.toLowerCase();
  if (normalized.endsWith(".")) {
    normalized = normalized.slice(0, -1);
    if (normalized.endsWith(".")) return null;
  }
  if (!normalized || normalized.startsWith(".") || normalized.includes("..")) return null;
  return normalized;
}

/**
 * Parses an exact serialized origin (`scheme://host[:port]`) and returns its canonical form
 * (lowercase/punycode host, default port removed, single trailing dot removed). Paths, queries,
 * hashes, credentials, whitespace, comma-separated values and non-http(s) schemes are refused.
 */
export function parseOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  if (value !== value.trim() || /\s/.test(value)) return null;
  if (!/^https?:\/\//i.test(value)) return null;
  const authority = value.slice(value.indexOf("://") + 3);
  if (!authority || authority.endsWith(":") || /[/\\?#@,]/.test(authority)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
  const hostname = normalizeHostname(url.hostname);
  if (!hostname) return null;
  return `${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`;
}

/**
 * Validates and normalizes HUB_PUBLIC_URL once at startup. Unset/blank means no public origin;
 * a non-empty value must be an http(s) origin only (an optional single trailing slash is accepted
 * and removed). Invalid values throw so the server fails fast instead of rejecting every browser.
 */
export function parsePublicUrl(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const candidate = trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
  const origin = parseOrigin(candidate);
  if (!origin) {
    throw new RangeError(
      "HUB_PUBLIC_URL must be an http(s) origin only, for example https://hub.example.com (no path, query, credentials, or hash)",
    );
  }
  return origin;
}

function originFromRequest(protocol: string | undefined, host: string | undefined): string | null {
  if (protocol !== "http" && protocol !== "https") return null;
  if (typeof host !== "string" || host.length === 0) return null;
  if (host !== host.trim() || /[\s/\\?#@,]/.test(host)) return null;
  return parseOrigin(`${protocol}://${host}`);
}

/**
 * Reads Fastify's trust-proxy-aware `request.host` (which only honors X-Forwarded-Host from a
 * trusted peer and takes the last comma-separated entry). A blank trusted X-Forwarded-Host is
 * treated as absent and falls back to the Host header instead of suppressing it.
 */
export function requestHostOf(request: { host?: unknown; headers: HeaderRecord }): string {
  const fastifyHost = typeof request.host === "string" ? request.host : "";
  if (fastifyHost.trim() !== "") return fastifyHost;
  const headerHost = request.headers.host;
  return typeof headerHost === "string" ? headerHost : "";
}

/**
 * Same-origin check for browser requests and WebSocket upgrades.
 * Requests without an Origin header (curl, scripts, server-to-server) are left to token auth.
 * A present Origin must be a proper http(s) origin. When a normalized public origin is configured,
 * only that origin is accepted; otherwise it must match the trust-proxy-aware request protocol+host.
 */
export function isAllowedOrigin(
  headers: HeaderRecord,
  request: OriginRequestContext,
  publicOrigin: string | null = null,
): boolean {
  const rawOrigin = headers.origin;
  if (rawOrigin === undefined) return true;
  if (typeof rawOrigin !== "string") return false;
  const origin = parseOrigin(rawOrigin);
  if (!origin) return false;
  if (publicOrigin !== null) return origin === publicOrigin;
  const expected = originFromRequest(request.protocol, request.host);
  return expected !== null && origin === expected;
}

/**
 * Registers the cross-origin guard on every route, static file and WebSocket upgrade (onRequest).
 * Uses Fastify request.host/request.protocol so HUB_TRUST_PROXY controls X-Forwarded-* trust.
 */
export function registerOriginPolicy(app: FastifyInstance, publicUrl: string | null = null): void {
  const publicOrigin = publicUrl === null ? null : parsePublicUrl(publicUrl);
  app.addHook("onRequest", async (request, reply) => {
    if (!isAllowedOrigin(request.headers, { protocol: request.protocol, host: requestHostOf(request) }, publicOrigin)) {
      reply.header("cache-control", "no-store");
      return reply.code(403).send({ error: "허용되지 않은 출처입니다.", code: "bad_origin", detail: null });
    }
  });
}
