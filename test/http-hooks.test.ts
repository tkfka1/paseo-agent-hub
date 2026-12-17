import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { SESSION_COOKIE, TokenAuth } from "../server/auth.ts";
import { AuditLog } from "../server/audit.ts";
import { PUBLIC_API, registerApiAuth, registerHttpMetrics, registerSecurityHeaders, requestIdOf } from "../server/http.ts";
import { metrics, renderMetrics, resetMetrics } from "../server/metrics.ts";
import { metricsRoutes } from "../server/routes/metrics.ts";
import { filesRoutes } from "../server/routes/files.ts";
import { authRoutes } from "../server/routes/auth.ts";
import { memoryStorage } from "./helpers.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const requestIdApp = () => Fastify({ genReqId: (request) => requestIdOf(request.headers["x-request-id"]) });

test("requestIdOf keeps bounded safe inbound ids and generates UUIDs otherwise", () => {
  assert.equal(requestIdOf("client-123_A.b"), "client-123_A.b");
  for (const invalid of [undefined, null, "", "a b", "a\r\nb", "<script>", "x".repeat(129), ["a"], "a/b", "id:1"]) {
    assert.match(requestIdOf(invalid), UUID, `invalid inbound id ${JSON.stringify(invalid)} gets a UUID`);
  }
  assert.notEqual(requestIdOf(undefined), requestIdOf(undefined));
});

test("security headers and x-request-id apply to normal and custom-CSP/PDF responses", async () => {
  const app = requestIdApp();
  try {
    registerSecurityHeaders(app);
    app.get("/custom-csp", async (_request, reply) => {
      reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'self'");
      reply.header("x-frame-options", "SAMEORIGIN");
      reply.header("x-content-type-options", "nosniff");
      return reply.send("custom");
    });
    await filesRoutes(
      app,
      {
        manager: {
          connection: () => ({
            readAgentFile: async (_agentId: string, path: string) =>
              path.endsWith(".pdf")
                ? { mime: "application/pdf", bytes: Buffer.from("%PDF-1.7\n1 0 obj\n"), size: 15 }
                : { mime: "text/plain", bytes: Buffer.from("hello"), size: 5 },
          }),
        },
      } as never,
    );

    const normal = await app.inject({ method: "GET", url: "/missing" });
    assert.equal(normal.statusCode, 404);
    assert.match(String(normal.headers["x-request-id"] ?? ""), UUID);
    assert.equal(normal.headers["x-content-type-options"], "nosniff");
    assert.equal(normal.headers["x-frame-options"], "DENY");
    assert.equal(normal.headers["referrer-policy"], "no-referrer");
    assert.match(String(normal.headers["permissions-policy"] ?? ""), /microphone=\(self\)/);
    assert.match(String(normal.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);

    const custom = await app.inject({ method: "GET", url: "/custom-csp", headers: { "x-request-id": "req-abc_123" } });
    assert.equal(custom.statusCode, 200);
    assert.equal(custom.headers["x-request-id"], "req-abc_123");
    assert.equal(custom.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'self'");
    assert.equal(custom.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(custom.headers["x-content-type-options"], "nosniff");
    assert.equal(custom.headers["referrer-policy"], "no-referrer");
    assert.match(String(custom.headers["permissions-policy"] ?? ""), /microphone=\(self\)/);

    const pdf = await app.inject({ method: "GET", url: "/api/hosts/h1/agents/a1/file/raw?path=doc.pdf" });
    assert.equal(pdf.statusCode, 200);
    assert.equal(pdf.headers["content-type"], "application/pdf");
    assert.equal(pdf.headers["content-security-policy"], "default-src 'none'; object-src 'self'; frame-ancestors 'self'");
    assert.equal(pdf.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(pdf.headers["x-content-type-options"], "nosniff");
    assert.equal(pdf.headers["referrer-policy"], "no-referrer");
    assert.match(String(pdf.headers["x-request-id"] ?? ""), UUID);
    assert.match(String(pdf.headers["permissions-policy"] ?? ""), /microphone=\(self\)/);

    const raw = await app.inject({ method: "GET", url: "/api/hosts/h1/agents/a1/file/raw?path=note.txt" });
    assert.equal(raw.statusCode, 200);
    assert.equal(raw.headers["x-frame-options"], "DENY");
    assert.match(String(raw.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);
    assert.match(String(raw.headers["x-request-id"] ?? ""), UUID);
  } finally {
    await app.close();
  }
});

test("CSP connect-src follows the trust-proxy-aware request host instead of raw X-Forwarded-Host", async () => {
  const untrusted = Fastify({ trustProxy: false });
  const trusted = Fastify({ trustProxy: true });
  try {
    for (const app of [untrusted, trusted]) {
      registerSecurityHeaders(app);
      app.get("/", async () => "ok");
    }

    const untrustedSpoof = await untrusted.inject({
      method: "GET",
      url: "/",
      headers: { host: "hub.example.com", "x-forwarded-host": "evil.example" },
    });
    assert.equal(untrustedSpoof.statusCode, 200);
    assert.match(String(untrustedSpoof.headers["content-security-policy"]), /connect-src 'self' wss:\/\/hub\.example\.com ws:\/\/hub\.example\.com/);
    assert.doesNotMatch(String(untrustedSpoof.headers["content-security-policy"]), /evil\.example/);

    const trustedLast = await trusted.inject({
      method: "GET",
      url: "/",
      headers: { host: "internal:8787", "x-forwarded-host": "evil.example, hub.example.com" },
    });
    assert.equal(trustedLast.statusCode, 200);
    assert.match(String(trustedLast.headers["content-security-policy"]), /connect-src 'self' wss:\/\/hub\.example\.com ws:\/\/hub\.example\.com/);
    assert.doesNotMatch(String(trustedLast.headers["content-security-policy"]), /evil\.example|internal/);

    const trustedBlank = await trusted.inject({
      method: "GET",
      url: "/",
      headers: { host: "hub.example.com", "x-forwarded-host": "   " },
    });
    assert.equal(trustedBlank.statusCode, 200);
    assert.match(String(trustedBlank.headers["content-security-policy"]), /connect-src 'self' wss:\/\/hub\.example\.com ws:\/\/hub\.example\.com/);

    const invalidHost = await untrusted.inject({
      method: "GET",
      url: "/",
      headers: { host: "evil.example;script-src *" },
    });
    assert.equal(invalidHost.statusCode, 200);
    assert.match(String(invalidHost.headers["content-security-policy"]), /connect-src 'self';/);
  } finally {
    await Promise.all([untrusted.close(), trusted.close()]);
  }
});

test("/api auth rejects malformed cookies with 401 (not 500), keeps metrics protected, and records HTTP metrics", async () => {
  resetMetrics();
  assert.equal(PUBLIC_API.has("/api/metrics"), false, "/api/metrics must not be public");
  for (const path of ["/api/session", "/api/login", "/api/logout", "/api/version", "/api/passkeys/login/options", "/api/passkeys/login"]) {
    assert.ok(PUBLIC_API.has(path), `${path} is a documented public login/session endpoint`);
  }
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = requestIdApp();
  try {
    registerSecurityHeaders(app);
    registerApiAuth(app, auth);
    registerHttpMetrics(app);
    await metricsRoutes(app);

    const malformed = await app.inject({ method: "GET", url: "/api/metrics", headers: { cookie: `${SESSION_COOKIE}=%E0%A4%A` } });
    assert.equal(malformed.statusCode, 401);
    assert.equal(malformed.json().code, "unauthorized");
    assert.match(String(malformed.headers["x-request-id"] ?? ""), UUID);
    assert.equal(metrics.httpRequests.get({ method: "GET", route: "/api/metrics", status: "401" }), 1);

    // Mixed cookies: a malformed unrelated cookie does not break a valid session cookie.
    const value = auth.issueSession().value;
    const mixed = await app.inject({
      method: "GET",
      url: "/api/metrics",
      headers: { cookie: `other=%E0%A4%A; ${SESSION_COOKIE}=${encodeURIComponent(value)}; duplicate=1` },
    });
    assert.equal(mixed.statusCode, 200);
    assert.match(mixed.body, /# HELP hub_http_requests_total/);
  } finally {
    await app.close();
    resetMetrics();
  }
});

test("HTTP metrics use route patterns, record status and latency, and label unmatched routes", async () => {
  resetMetrics();
  const app = Fastify();
  try {
    registerHttpMetrics(app);
    app.get("/api/items/:id", async () => ({ ok: true }));
    const found = await app.inject({ method: "GET", url: "/api/items/123?secret=1" });
    assert.equal(found.statusCode, 200);
    assert.equal(metrics.httpRequests.get({ method: "GET", route: "/api/items/:id", status: "200" }), 1);
    const exposed = renderMetrics();
    assert.match(exposed, /hub_http_requests_total\{method="GET",route="\/api\/items\/:id",status="200"\} 1/);
    assert.doesNotMatch(exposed, /items\/123|secret=1/, "raw URL is never a label");
    assert.match(exposed, /hub_http_request_duration_seconds_count\{method="GET",route="\/api\/items\/:id"\} 1/);

    const missing = await app.inject({ method: "GET", url: "/no/such/path" });
    assert.equal(missing.statusCode, 404);
    assert.equal(metrics.httpRequests.get({ method: "GET", route: "unmatched", status: "404" }), 1);
  } finally {
    await app.close();
    resetMetrics();
  }
});

test("passkey login attempts consume the shared login rate limit", async () => {
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    const audit = new AuditLog(storage);
    await audit.load();
    await authRoutes(app, { auth, storage, audit });
    let last = { statusCode: 0, code: "" };
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({ method: "POST", url: "/api/passkeys/login", payload: { response: {} } });
      last = { statusCode: res.statusCode, code: String(res.json().code ?? "") };
    }
    assert.equal(last.statusCode, 429);
    assert.equal(last.code, "rate_limited");
    await audit.flush();
  } finally {
    await app.close();
  }
});
