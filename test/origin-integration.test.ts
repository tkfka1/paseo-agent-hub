import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { TokenAuth } from "../server/auth.ts";
import { parseTrustProxy } from "../server/config.ts";
import { registerApiAuth, registerHttpMetrics, registerSecurityHeaders, requestIdOf } from "../server/http.ts";
import { registerOriginPolicy } from "../server/origin.ts";
import { renderMetrics, resetMetrics } from "../server/metrics.ts";
import { memoryStorage } from "./helpers.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN = "origin-integration-token-0123456789";

function wsUpgrade(port: number, extraHeaders: Record<string, string>): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = "";
    const socket = connect({ host: "127.0.0.1", port }, () => {
      const lines = [
        "GET /api/ws HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
      ];
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    });
    const finish = (result: { status: number; headers: string; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error(`ws upgrade timed out: ${buffer}`)), 5000);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      const split = buffer.indexOf("\r\n\r\n");
      if (split < 0) return;
      const headers = buffer.slice(0, split);
      const statusLine = headers.split("\r\n")[0] ?? "";
      const match = /^HTTP\/1\.1 (\d{3})/.exec(statusLine);
      if (!match) return fail(new Error(`malformed HTTP response: ${statusLine}`));
      const status = Number(match[1]);
      if (status === 101) return finish({ status, headers, body: "" });
      const body = buffer.slice(split + 4);
      const lengthHeader = /\r\ncontent-length:\s*(\d+)/i.exec(headers);
      const expected = lengthHeader ? Number(lengthHeader[1]) : 0;
      if (body.length >= expected) finish({ status, headers, body: body.slice(0, expected) });
    });
    socket.on("end", () => {
      if (!settled) fail(new Error(`ws connection ended before response: ${buffer}`));
    });
    socket.on("error", fail);
  });
}

test("origin policy protects static, health, 404 and API routes with 403 headers, metrics and no CORS", async () => {
  resetMetrics();
  const webDir = await mkdtemp(join(tmpdir(), "hub-origin-web-"));
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: TOKEN, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify({ trustProxy: false, genReqId: (request) => requestIdOf(request.headers["x-request-id"]) });
  try {
    await writeFile(join(webDir, "index.html"), "<html>hub</html>");
    registerSecurityHeaders(app);
    registerOriginPolicy(app, null);
    registerApiAuth(app, auth);
    registerHttpMetrics(app);
    await app.register(fastifyStatic, { root: webDir, wildcard: false, cacheControl: false });
    app.get("/healthz", async () => ({ ok: true }));
    app.get("/api/private", async () => ({ ok: true }));
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
      return reply.sendFile("index.html");
    });

    const evilHeaders = { host: "hub.example.com", origin: "https://evil.example", "x-forwarded-host": "evil.example" };
    for (const url of ["/index.html", "/healthz", "/api/private", "/missing"]) {
      const response = await app.inject({ method: "GET", url, headers: { ...evilHeaders, "x-request-id": "origin-test-id" } });
      assert.equal(response.statusCode, 403, `${url} must reject cross-origin`);
      assert.deepEqual(response.json(), { error: "허용되지 않은 출처입니다.", code: "bad_origin", detail: null });
      assert.equal(response.headers["x-request-id"], "origin-test-id");
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["x-content-type-options"], "nosniff");
      assert.equal(response.headers["x-frame-options"], "DENY");
      assert.equal(response.headers["referrer-policy"], "no-referrer");
      assert.match(String(response.headers["permissions-policy"] ?? ""), /microphone=\(self\)/);
      assert.match(String(response.headers["content-security-policy"] ?? ""), /connect-src 'self' wss:\/\/hub\.example\.com ws:\/\/hub\.example\.com/);
      assert.doesNotMatch(String(response.headers["content-security-policy"] ?? ""), /evil\.example/);
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      assert.ok(!response.body.includes("evil.example") && !response.body.includes("hub.example.com"), "403 body does not leak Origin/Host");
    }

    const generatedId = await app.inject({ method: "GET", url: "/healthz", headers: evilHeaders });
    assert.equal(generatedId.statusCode, 403);
    assert.match(String(generatedId.headers["x-request-id"] ?? ""), UUID);
    assert.match(renderMetrics(), /hub_http_requests_total\{method="GET",route="[^"]+",status="403"\} [1-9]/);

    const sameOrigin = { host: "hub.example.com", origin: "http://hub.example.com" };
    const staticResponse = await app.inject({ method: "GET", url: "/index.html", headers: sameOrigin });
    assert.equal(staticResponse.statusCode, 200);
    assert.equal(staticResponse.body, "<html>hub</html>");
    assert.equal(staticResponse.headers["access-control-allow-origin"], undefined);

    const health = await app.inject({ method: "GET", url: "/healthz", headers: sameOrigin });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });
    const healthNoOrigin = await app.inject({ method: "GET", url: "/healthz", headers: { host: "hub.example.com" } });
    assert.equal(healthNoOrigin.statusCode, 200);

    const fallback = await app.inject({ method: "GET", url: "/missing", headers: sameOrigin });
    assert.equal(fallback.statusCode, 200);
    assert.equal(fallback.body, "<html>hub</html>");

    const unauthorized = await app.inject({ method: "GET", url: "/api/private", headers: sameOrigin });
    assert.equal(unauthorized.statusCode, 401);
    assert.equal(unauthorized.json().code, "unauthorized");
    const noOriginUnauthorized = await app.inject({ method: "GET", url: "/api/private", headers: { host: "hub.example.com" } });
    assert.equal(noOriginUnauthorized.statusCode, 401);
    const authorized = await app.inject({
      method: "GET",
      url: "/api/private",
      headers: { ...sameOrigin, authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(authorized.statusCode, 200);
    assert.deepEqual(authorized.json(), { ok: true });

    const missingApi = await app.inject({
      method: "GET",
      url: "/api/missing",
      headers: { ...sameOrigin, authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(missingApi.statusCode, 404);
    const missingApiEvil = await app.inject({ method: "GET", url: "/api/missing", headers: evilHeaders });
    assert.equal(missingApiEvil.statusCode, 403);
    assert.equal(missingApiEvil.json().code, "bad_origin");
  } finally {
    await app.close();
    await rm(webDir, { recursive: true, force: true });
    resetMetrics();
  }
});

test("trustProxy controls X-Forwarded-Host/Proto with Fastify last-entry and spoof semantics", async () => {
  const makeApp = (trustProxy: boolean | string | string[], publicUrl: string | null = null) => {
    const app = Fastify({ trustProxy, logger: false });
    registerOriginPolicy(app, publicUrl);
    app.get("/ok", async () => ({ ok: true }));
    return app;
  };

  const noProxy = makeApp(false);
  const untrustedPeer = makeApp("10.0.0.1");
  const trustedProxy = makeApp(true);
  const trustedProxyList = makeApp(parseTrustProxy("127.0.0.1, 10.0.0.0/8"));
  const publicUrlApp = makeApp(false, "https://hub.example.com");
  try {
    // Untrusted peers cannot spoof X-Forwarded-Host (even with matching Origin) or X-Forwarded-Proto.
    for (const app of [noProxy, untrustedPeer]) {
      const spoofedHost = await app.inject({
        method: "GET",
        url: "/ok",
        headers: { host: "hub.example.com", origin: "http://evil.example", "x-forwarded-host": "evil.example" },
      });
      assert.equal(spoofedHost.statusCode, 403, "Origin evil + XFH evil from untrusted peer must be rejected");
      assert.equal(spoofedHost.json().code, "bad_origin");

      const spoofedProto = await app.inject({
        method: "GET",
        url: "/ok",
        headers: { host: "hub.example.com", origin: "https://hub.example.com", "x-forwarded-proto": "https" },
      });
      assert.equal(spoofedProto.statusCode, 403, "X-Forwarded-Proto from untrusted peer must be ignored");
      const ignoredXfh = await app.inject({
        method: "GET",
        url: "/ok",
        headers: { host: "hub.example.com", origin: "http://hub.example.com", "x-forwarded-host": "evil.example" },
      });
      assert.equal(ignoredXfh.statusCode, 200, "untrusted XFH is ignored and Host is used");
    }

    // From a trusted proxy Fastify honors the last comma entry; appended "evil, hub" rejects Origin evil.
    const firstEntryAttack = await trustedProxy.inject({
      method: "GET",
      url: "/ok",
      headers: {
        host: "internal:8787",
        origin: "https://evil.example",
        "x-forwarded-host": "evil.example, hub.example.com",
        "x-forwarded-proto": "http, https",
      },
    });
    assert.equal(firstEntryAttack.statusCode, 403);
    assert.equal(firstEntryAttack.json().code, "bad_origin");

    const trustedLastEntry = await trustedProxy.inject({
      method: "GET",
      url: "/ok",
      headers: {
        host: "internal:8787",
        origin: "https://hub.example.com",
        "x-forwarded-host": "evil.example, hub.example.com:443",
        "x-forwarded-proto": "http, https",
      },
    });
    assert.equal(trustedLastEntry.statusCode, 200);

    // A proxy address/CIDR list from HUB_TRUST_PROXY trusts XFH/XFP so HTTPS browser Origins pass.
    const trustedListedProxy = await trustedProxyList.inject({
      method: "GET",
      url: "/ok",
      headers: {
        host: "hub.example.com",
        origin: "https://hub.example.com",
        "x-forwarded-host": "hub.example.com",
        "x-forwarded-proto": "https",
      },
    });
    assert.equal(trustedListedProxy.statusCode, 200);

    const trustedSchemeMismatch = await trustedProxy.inject({
      method: "GET",
      url: "/ok",
      headers: {
        host: "internal:8787",
        origin: "http://hub.example.com",
        "x-forwarded-host": "evil.example, hub.example.com",
        "x-forwarded-proto": "http, https",
      },
    });
    assert.equal(trustedSchemeMismatch.statusCode, 403);

    // A blank trusted X-Forwarded-Host falls back to Host instead of disabling same-origin.
    for (const blank of ["", "   "]) {
      const blankXfh = await trustedProxy.inject({
        method: "GET",
        url: "/ok",
        headers: { host: "hub.example.com", origin: "http://hub.example.com", "x-forwarded-host": blank },
      });
      assert.equal(blankXfh.statusCode, 200, `blank XFH ${JSON.stringify(blank)} falls back to Host`);
    }

    // Public origin replaces Host/protocol matching and still enforces the scheme.
    const publicSame = await publicUrlApp.inject({
      method: "GET",
      url: "/ok",
      headers: { host: "internal:8787", origin: "https://hub.example.com" },
    });
    assert.equal(publicSame.statusCode, 200);
    const publicScheme = await publicUrlApp.inject({
      method: "GET",
      url: "/ok",
      headers: { host: "hub.example.com", origin: "http://hub.example.com" },
    });
    assert.equal(publicScheme.statusCode, 403);
    const publicOther = await publicUrlApp.inject({
      method: "GET",
      url: "/ok",
      headers: { host: "other.example", origin: "https://other.example" },
    });
    assert.equal(publicOther.statusCode, 403);

    const invalidApp = Fastify({ logger: false });
    assert.throws(() => registerOriginPolicy(invalidApp, "https://hub.example.com/path"), /HUB_PUBLIC_URL must be an http\(s\) origin only/);
    await invalidApp.close();
  } finally {
    await Promise.all([noProxy.close(), untrustedPeer.close(), trustedProxy.close(), trustedProxyList.close(), publicUrlApp.close()]);
  }
});

test("real WebSocket upgrades reject bad origins with 403 and allow same-origin or Origin-less authenticated upgrades", async () => {
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: TOKEN, dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify({ trustProxy: false, forceCloseConnections: true, genReqId: (request) => requestIdOf(request.headers["x-request-id"]) });
  const sockets: Array<{ terminate: () => void }> = [];
  try {
    await app.register(fastifyWebsocket, { options: { maxPayload: 1024 * 1024 } });
    registerSecurityHeaders(app);
    registerOriginPolicy(app, null);
    registerApiAuth(app, auth);
    app.get("/api/ws", { websocket: true }, (socket) => {
      sockets.push(socket);
      socket.send("ready");
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address === "object");
    const port = address.port;
    const origin = `http://127.0.0.1:${port}`;

    const evil = await wsUpgrade(port, { origin: "https://evil.example", "x-forwarded-host": "evil.example" });
    assert.equal(evil.status, 403);
    assert.equal(JSON.parse(evil.body).code, "bad_origin");
    assert.match(evil.headers, /\r\nx-request-id:\s*[0-9a-f-]{36}/i);
    assert.match(evil.headers, /\r\nx-content-type-options:\s*nosniff/i);
    assert.match(evil.headers, /\r\nx-frame-options:\s*DENY/i);
    assert.match(evil.headers, /\r\ncontent-security-policy:\s*default-src 'self'/i);
    assert.match(evil.headers, /\r\ncache-control:\s*no-store/i);
    assert.doesNotMatch(evil.headers, /\r\naccess-control-allow-origin:/i);

    const evilNoAuth = await wsUpgrade(port, { origin: "https://evil.example" });
    assert.equal(evilNoAuth.status, 403, "origin check runs before /api auth");

    const sameOriginAuth = await wsUpgrade(port, { origin, authorization: `Bearer ${TOKEN}` });
    assert.equal(sameOriginAuth.status, 101);
    const noOriginAuth = await wsUpgrade(port, { authorization: `Bearer ${TOKEN}` });
    assert.equal(noOriginAuth.status, 101);

    const sameOriginNoAuth = await wsUpgrade(port, { origin });
    assert.equal(sameOriginNoAuth.status, 401);
  } finally {
    for (const socket of sockets) socket.terminate();
    await app.close();
  }
});
