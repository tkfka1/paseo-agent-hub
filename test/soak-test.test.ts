import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import net from "node:net";
import { fileURLToPath } from "node:url";
import {
  CLEARED_HUB_ENV,
  ConfigError,
  MetricsError,
  buildChildEnv,
  evaluateSoak,
  parseConfig,
  parseMetrics,
  watchLingerSocket,
  type SoakConfig,
  type SoakResult,
} from "../scripts/soak-test-lib.mjs";

test("soak config validates defaults and valid overrides", () => {
  const defaults = parseConfig({});
  assert.deepEqual(defaults, {
    durationSec: 60,
    durationMs: 60_000,
    concurrency: 4,
    wsClients: 2,
    maxHeapGrowthMb: 64,
    maxRssGrowthMb: 128,
    maxFdGrowth: 32,
  });
  const custom = parseConfig({
    SOAK_DURATION_SEC: "2.5",
    SOAK_CONCURRENCY: "8",
    SOAK_WS_CLIENTS: "0",
    SOAK_MAX_HEAP_GROWTH_MB: "12.5",
    SOAK_MAX_RSS_GROWTH_MB: "0",
    SOAK_MAX_FD_GROWTH: "0",
  });
  assert.equal(custom.durationSec, 2.5);
  assert.equal(custom.durationMs, 2500);
  assert.equal(custom.concurrency, 8);
  assert.equal(custom.wsClients, 0);
  assert.equal(custom.maxHeapGrowthMb, 12.5);
  assert.equal(custom.maxRssGrowthMb, 0);
  assert.equal(custom.maxFdGrowth, 0);
});

test("soak config rejects non-finite, fractional integer and out-of-range values", () => {
  const invalid: Array<Record<string, string>> = [
    { SOAK_DURATION_SEC: "abc" },
    { SOAK_DURATION_SEC: "NaN" },
    { SOAK_DURATION_SEC: "Infinity" },
    { SOAK_DURATION_SEC: "" },
    { SOAK_DURATION_SEC: "0" },
    { SOAK_DURATION_SEC: "-1" },
    { SOAK_DURATION_SEC: "0.5" },
    { SOAK_DURATION_SEC: "86401" },
    { SOAK_CONCURRENCY: "NaN" },
    { SOAK_CONCURRENCY: "0" },
    { SOAK_CONCURRENCY: "1.5" },
    { SOAK_CONCURRENCY: "1001" },
    { SOAK_WS_CLIENTS: "NaN" },
    { SOAK_WS_CLIENTS: "-1" },
    { SOAK_WS_CLIENTS: "1.5" },
    { SOAK_WS_CLIENTS: "1001" },
    { SOAK_MAX_HEAP_GROWTH_MB: "NaN" },
    { SOAK_MAX_HEAP_GROWTH_MB: "-1" },
    { SOAK_MAX_HEAP_GROWTH_MB: "1e7" },
    { SOAK_MAX_RSS_GROWTH_MB: "Infinity" },
    { SOAK_MAX_RSS_GROWTH_MB: "-5" },
    { SOAK_MAX_FD_GROWTH: "NaN" },
    { SOAK_MAX_FD_GROWTH: "-1" },
    { SOAK_MAX_FD_GROWTH: "1.5" },
    { SOAK_MAX_FD_GROWTH: "1000001" },
  ];
  for (const env of invalid) {
    assert.throws(
      () => parseConfig(env),
      (error: unknown) => error instanceof ConfigError && Object.keys(env).some((name) => (error as Error).message.includes(name)),
      JSON.stringify(env),
    );
  }
  assert.throws(
    () => parseConfig({ SOAK_DURATION_SEC: "abc", SOAK_CONCURRENCY: "0" }),
    (error: unknown) => error instanceof ConfigError && /SOAK_DURATION_SEC/.test((error as Error).message) && /SOAK_CONCURRENCY/.test((error as Error).message),
  );
});

test("soak CLI exits 2 for invalid configuration before spawning", () => {
  const script = fileURLToPath(new URL("../scripts/soak-test.mjs", import.meta.url));
  const bad = spawnSync(process.execPath, [script], {
    env: { PATH: process.env.PATH, SOAK_DURATION_SEC: "abc" },
    encoding: "utf8",
  });
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /Invalid configuration: SOAK_DURATION_SEC must be a finite number/);
  const negative = spawnSync(process.execPath, [script], {
    env: { PATH: process.env.PATH, SOAK_WS_CLIENTS: "-1", SOAK_MAX_FD_GROWTH: "1.5" },
    encoding: "utf8",
  });
  assert.equal(negative.status, 2, negative.stderr);
  assert.match(negative.stderr, /SOAK_WS_CLIENTS must be >= 0 and <= 1000/);
  assert.match(negative.stderr, /SOAK_MAX_FD_GROWTH must be an integer/);
});

test("soak child env strips inherited HUB_* settings and explicitly clears external targets", () => {
  const env = buildChildEnv({
    env: {
      PATH: "/usr/bin",
      HOME: "/home/tester",
      HUB_TOKEN: "real-token",
      HUB_DATABASE_URL: "postgres://real",
      HUB_ORACLE_CONNECT_STRING: "real-oracle",
      HUB_ORACLE_USER: "real-user",
      HUB_ORACLE_PASSWORD: "real-password",
      HUB_ORACLE_WALLET_DIR: "/real/wallet",
      HUB_ORACLE_WALLET_PASSWORD: "real-wallet-password",
      HUB_ENCRYPTION_KEY: "real-key",
      HUB_BACKUP_DIR: "/real/backups",
      HUB_BACKUP_S3_BUCKET: "real-bucket",
      HUB_BACKUP_S3_ACCESS_KEY: "real-access",
      HUB_BACKUP_S3_SECRET_KEY: "real-secret",
      HUB_BACKUP_S3_ENDPOINT: "https://real-s3",
      HUB_PUBLIC_URL: "https://real-hub",
      HUB_TRUST_PROXY: "true",
      HUB_UNLISTED_SETTING: "must-not-leak",
    },
    port: 12345,
    dataDir: "/tmp/soak/data",
    webDir: "/tmp/soak/web",
    token: "soak-token",
  });
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/tester");
  assert.equal(env.HUB_HOST, "127.0.0.1");
  assert.equal(env.HUB_PORT, "12345");
  assert.equal(env.HUB_TOKEN, "soak-token");
  assert.equal(env.HUB_DATA_DIR, "/tmp/soak/data");
  assert.equal(env.HUB_WEB_DIR, "/tmp/soak/web");
  assert.equal(env.LOG_LEVEL, "error");
  assert.equal(env.HUB_UNLISTED_SETTING, undefined);
  for (const name of CLEARED_HUB_ENV) assert.equal(env[name], "", `${name} must be blanked`);
  assert.equal(env.HUB_ORACLE_CONNECT_STRING, "");
  assert.equal(env.HUB_ORACLE_PASSWORD, "");
  assert.equal(env.HUB_BACKUP_DIR, "");
  assert.equal(env.HUB_BACKUP_S3_SECRET_KEY, "");
  assert.equal(env.HUB_ENCRYPTION_KEY, "");
  assert.equal(env.HUB_DATABASE_URL, "");
});

const metricsText = (lines: string[]) => ["# HELP hub_http_requests_total reqs", "# TYPE hub_http_requests_total counter", 'hub_http_requests_total{method="GET",route="/api/state",status="200"} 3', ...lines].join("\n");

test("parseMetrics strictly parses finite gauge samples and labels/histograms", () => {
  const parsed = parseMetrics(
    metricsText([
      "# HELP hub_ws_connections Open live-update WebSocket connections",
      "# TYPE hub_ws_connections gauge",
      "hub_ws_connections 2",
      "# HELP hub_process_memory_rss_bytes Resident set size in bytes",
      "# TYPE hub_process_memory_rss_bytes gauge",
      "hub_process_memory_rss_bytes 1.5e+8",
      "# TYPE hub_process_memory_heap_used_bytes gauge",
      "hub_process_memory_heap_used_bytes +42000000",
      'hub_http_request_duration_seconds_bucket{le="0.005",route="/api/state"} 1',
      "hub_http_request_duration_seconds_sum 0.25",
    ]),
  );
  assert.deepEqual(parsed, { rss: 150_000_000, heap: 42_000_000, ws: 2 });
});

test("parseMetrics requires a TYPE gauge and rejects malformed/non-finite/duplicate target samples", () => {
  const base = [
    "# TYPE hub_process_memory_rss_bytes gauge",
    "# TYPE hub_process_memory_heap_used_bytes gauge",
    "# TYPE hub_ws_connections gauge",
    "hub_process_memory_rss_bytes 100",
    "hub_process_memory_heap_used_bytes 50",
    "hub_ws_connections 1",
  ];
  const expectInvalid = (lines: string[], pattern: RegExp, options?: { allowAbsentWs?: boolean }) => {
    assert.throws(
      () => parseMetrics(lines.join("\n"), options),
      (error: unknown) => error instanceof MetricsError && pattern.test((error as Error).message),
      lines.join("\n"),
    );
  };
  expectInvalid(base.filter((line) => !line.includes("TYPE hub_process_memory_rss_bytes")), /hub_process_memory_rss_bytes must have TYPE gauge/);
  expectInvalid(base.map((line) => line.replace("# TYPE hub_ws_connections gauge", "# TYPE hub_ws_connections counter")), /hub_ws_connections must have TYPE gauge/);
  expectInvalid(base.map((line) => line.replace("hub_process_memory_rss_bytes 100", "hub_process_memory_rss_bytes NaN")), /invalid metric value/);
  expectInvalid(base.map((line) => line.replace("hub_process_memory_heap_used_bytes 50", "hub_process_memory_heap_used_bytes Infinity")), /invalid metric value/);
  expectInvalid(base.map((line) => line.replace("hub_process_memory_heap_used_bytes 50", "hub_process_memory_heap_used_bytes 1x")), /invalid metric value/);
  expectInvalid([...base, "hub_process_memory_heap_used_bytes 60"], /duplicate sample/);
  expectInvalid(base.map((line) => line.replace("hub_ws_connections 1", "hub_ws_connections 1.5")), /non-negative integer/);
  expectInvalid(base.map((line) => line.replace("hub_ws_connections 1", "hub_ws_connections -1")), /non-negative integer/);
  expectInvalid(base.map((line) => line.replace("hub_ws_connections 1", 'hub_ws_connections{host="x"} 1')), /must not have labels/);
  expectInvalid(base.filter((line) => line !== "hub_process_memory_heap_used_bytes 50"), /hub_process_memory_heap_used_bytes metric is missing/);
  expectInvalid([...base, "hub_bad value extra"], /unexpected trailing tokens/);
});

test("parseMetrics treats absent hub_ws_connections as 0 only for HTTP-only soak", () => {
  const absent = [
    "# TYPE hub_process_memory_rss_bytes gauge",
    "# TYPE hub_process_memory_heap_used_bytes gauge",
    "# TYPE hub_ws_connections gauge",
    "hub_process_memory_rss_bytes 100",
    "hub_process_memory_heap_used_bytes 50",
  ].join("\n");
  assert.deepEqual(parseMetrics(absent, { allowAbsentWs: true }), { rss: 100, heap: 50, ws: 0 });
  assert.throws(
    () => parseMetrics(absent),
    (error: unknown) => error instanceof MetricsError && /hub_ws_connections metric is absent/.test((error as Error).message),
  );
});

function config(overrides: Partial<SoakConfig> = {}): SoakConfig {
  return { ...parseConfig({ SOAK_DURATION_SEC: "1", SOAK_WS_CLIENTS: "1" }), ...overrides };
}

type ResultOverrides = Partial<Omit<SoakResult, "traffic" | "memory" | "sampling">> & {
  traffic?: Partial<SoakResult["traffic"]>;
  memory?: Partial<SoakResult["memory"]>;
  sampling?: Partial<SoakResult["sampling"]>;
};

function result(overrides: ResultOverrides = {}): SoakResult {
  const base: SoakResult = {
    durationSec: 1,
    elapsedMs: 1000,
    traffic: {
      httpRequests: 10,
      httpErrors: 0,
      httpBytes: 1000,
      wsClients: 1,
      wsConnected: 1,
      wsAnswered: 1,
      wsPings: 4,
      wsPongs: 4,
      wsMissedPings: 0,
      wsErrors: 0,
      wsUnexpectedCloses: 0,
      wsConnectTimeouts: 0,
      wsCloseTimeouts: 0,
    },
    memory: {
      heapBeforeMb: 10,
      heapAfterMb: 10.5,
      heapGrowthMb: 0.5,
      rssBeforeMb: 50,
      rssAfterMb: 51,
      rssGrowthMb: 1,
    },
    wsOpenAfterClose: 0,
    fdBefore: 20,
    fdAfter: 21,
    fdGrowth: 1,
    thresholds: { maxHeapGrowthMb: 64, maxRssGrowthMb: 128, maxFdGrowth: 32 },
    samples: [{ atMs: 500, heapMb: 10.2, rssMb: 50.5, ws: 1 }],
    sampling: { count: 1, errors: 0, errorSamples: [] },
    errorSamples: [],
    lingerClosed: true,
    lingerClose: null,
  };
  const { traffic: trafficOverrides, memory: memoryOverrides, sampling: samplingOverrides, ...rest } = overrides;
  return {
    ...base,
    ...rest,
    traffic: { ...base.traffic, ...trafficOverrides },
    memory: { ...base.memory, ...memoryOverrides },
    sampling: { ...base.sampling, ...samplingOverrides },
  };
}

test("evaluateSoak passes clean measurements and fails with explicit reasons", () => {
  assert.deepEqual(evaluateSoak(result(), config()), { failed: false, reasons: [] });

  const failed = (overrides: ResultOverrides, pattern: RegExp, cfg: SoakConfig = config()) => {
    const outcome = evaluateSoak(result(overrides), cfg);
    assert.equal(outcome.failed, true, pattern.toString());
    assert.ok(outcome.reasons.some((reason) => pattern.test(reason)), `${pattern}: ${outcome.reasons.join("; ")}`);
  };

  failed({ elapsedMs: 500 }, /measured soak elapsed/);
  failed({ traffic: { httpRequests: 0 } }, /no HTTP requests/);
  failed({ traffic: { httpErrors: 1 } }, /1 HTTP request error/);
  failed({ memory: { heapGrowthMb: 65 } }, /heap growth 65\.0MB > 64MB/);
  failed({ memory: { rssGrowthMb: 129 } }, /RSS growth 129\.0MB > 128MB/);
  failed({ fdGrowth: 33 }, /FD growth/);
  failed({ memory: { heapGrowthMb: Number.NaN } }, /heap growth is not a finite measurement/);
  failed({ fdGrowth: Number.NaN }, /FD growth is not a finite measurement/);
  failed({ traffic: { wsConnected: 0 } }, /only 0\/1 WebSocket clients connected/);
  failed({ traffic: { wsAnswered: 0 } }, /only 0\/1 WebSocket clients answered pings/);
  failed({ traffic: { wsPings: 0 } }, /no WebSocket ping\/pong samples/);
  failed({ traffic: { wsPongs: 0, wsMissedPings: 1 } }, /WebSocket ping\(s\) were not answered/);
  failed({ traffic: { wsPongs: 0 } }, /no WebSocket ping\/pong samples/);
  failed({ traffic: { wsUnexpectedCloses: 1 } }, /unexpected WebSocket close/);
  failed({ traffic: { wsErrors: 1 } }, /1 WebSocket error/);
  failed({ traffic: { wsMissedPings: 1 } }, /WebSocket ping\(s\) were not answered/);
  failed({ traffic: { wsConnectTimeouts: 1 } }, /connection timeout/);
  failed({ traffic: { wsCloseTimeouts: 1 } }, /close timeout/);
  failed({ wsOpenAfterClose: 2 }, /hub_ws_connections is 2 after closing clients/);
  failed({ sampling: { count: 0 } }, /no metrics samples/);
  failed({ sampling: { errors: 1 } }, /metrics sample request\(s\) failed/);
  failed({ lingerClosed: false }, /linger WebSocket was not closed by graceful shutdown/);
  failed({ lingerClosed: null }, /linger WebSocket was not closed by graceful shutdown/);
  failed({ lingerClosed: undefined }, /linger WebSocket was not closed by graceful shutdown/);
  failed(
    {
      lingerClose: {
        closed: false,
        opened: true,
        code: null,
        reason: "",
        clean: false,
        afterOpenMs: null,
        closedAt: null,
        closedBeforeHubExit: null,
        error: null,
        terminateError: null,
      },
    },
    /close details report it was not closed/,
  );
  failed(
    {
      lingerClose: {
        closed: true,
        opened: true,
        code: 1000,
        reason: "",
        clean: true,
        afterOpenMs: 10,
        closedAt: 100,
        closedBeforeHubExit: true,
        error: "socket broke",
        terminateError: null,
      },
    },
    /linger WebSocket reported error: socket broke/,
  );
});

test("evaluateSoak tolerates small timer jitter at the duration boundary", () => {
  const oneSecond = config();
  assert.deepEqual(evaluateSoak(result({ elapsedMs: 999 }), oneSecond), { failed: false, reasons: [] });
  assert.deepEqual(evaluateSoak(result({ elapsedMs: 950 }), oneSecond), { failed: false, reasons: [] });
  assert.equal(evaluateSoak(result({ elapsedMs: 949 }), oneSecond).failed, true);
  assert.equal(evaluateSoak(result({ elapsedMs: Number.NaN }), oneSecond).failed, true);

  const fractional = config({ durationSec: 2.5, durationMs: 2500 });
  assert.deepEqual(evaluateSoak(result({ elapsedMs: 2499.2 }), fractional), { failed: false, reasons: [] });
  assert.equal(evaluateSoak(result({ elapsedMs: 2449 }), fractional).failed, true);
});

test("evaluateSoak supports zero WS clients consistently and skips linger check", () => {
  const httpOnly = config({ wsClients: 0 });
  const clean = result({
    lingerClosed: null,
    lingerClose: null,
    traffic: {
      wsClients: 0,
      wsConnected: 0,
      wsAnswered: 0,
      wsPings: 0,
      wsPongs: 0,
    },
  });
  assert.deepEqual(evaluateSoak(clean, httpOnly), { failed: false, reasons: [] });
  assert.equal(evaluateSoak(result({ wsOpenAfterClose: 1 }), httpOnly).failed, true);
  const unexpectedLinger = evaluateSoak(result({ lingerClosed: true, traffic: { wsClients: 0, wsConnected: 0, wsAnswered: 0, wsPings: 0, wsPongs: 0 } }), httpOnly);
  assert.ok(unexpectedLinger.reasons.some((reason) => /skipped during HTTP-only soak/.test(reason)));
});

class FakeLingerSocket extends EventEmitter {
  terminated = 0;
  terminateError: Error | null = null;
  terminate(): void {
    this.terminated += 1;
    if (this.terminateError) throw this.terminateError;
  }
}

test("linger socket watcher records close code, reason and timing and handles later errors", async () => {
  const ws = new FakeLingerSocket();
  let now = 100;
  const tracker = watchLingerSocket(ws, { timeoutMs: 100, now: () => now });
  const opening = tracker.opened;
  now = 105;
  ws.emit("open");
  assert.deepEqual(await opening, { openedAt: 105 });
  ws.emit("error", new Error("first transient"));
  ws.emit("error", new Error("second transient"));
  assert.equal(tracker.error, "first transient");
  now = 130;
  ws.emit("close", 1001, "server shutting down");
  const info = await tracker.waitClosed(50);
  assert.equal(info?.code, 1001);
  assert.equal(info?.reason, "server shutting down");
  assert.equal(info?.clean, true);
  assert.equal(info?.afterOpenMs, 25);
  assert.deepEqual(tracker.closeInfo, info);
  ws.emit("error", new Error("after close"));
  assert.equal(tracker.error, "first transient", "post-close errors remain handled without changing state");
  tracker.detach();
  assert.equal(tracker.detached, true);
  assert.equal(ws.listenerCount("open"), 0);
  assert.equal(ws.listenerCount("error"), 0);
  assert.equal(ws.listenerCount("close"), 0);
  tracker.detach();
});

test("linger socket watcher rejects open errors and timeouts, terminates, and cleans listeners", async (t) => {
  const ws = new FakeLingerSocket();
  const tracker = watchLingerSocket(ws, { timeoutMs: 100 });
  const opening = tracker.opened;
  ws.emit("error", new Error("refused"));
  await assert.rejects(() => opening, /error before open: refused/);
  assert.equal(ws.terminated, 1);
  assert.equal(ws.listenerCount("error"), 0);
  assert.equal(ws.listenerCount("close"), 0);
  assert.equal(tracker.detached, true);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const slow = new FakeLingerSocket();
    slow.terminateError = new Error("terminate failed");
    const slowTracker = watchLingerSocket(slow, { timeoutMs: 250 });
    const timedOut = assert.rejects(() => slowTracker.opened, /did not open within 250ms/);
    t.mock.timers.tick(250);
    await timedOut;
    assert.equal(slow.terminated, 1, "timeout terminates the socket");
    assert.equal(slowTracker.terminateError, "terminate failed", "terminate failures are recorded, not thrown");
    assert.equal(slowTracker.detached, true);
    assert.equal(slow.listenerCount("error"), 0);
    assert.equal(slow.listenerCount("close"), 0);
    assert.equal(slow.listenerCount("open"), 0);

    const closed = new FakeLingerSocket();
    const closedTracker = watchLingerSocket(closed, { timeoutMs: 1000 });
    const waiting = closedTracker.waitClosed(50);
    t.mock.timers.tick(50);
    assert.equal(await waiting, null);
    assert.equal(closedTracker.terminate(), true);
    assert.equal(closed.terminated, 1);
    closedTracker.detach();
  } finally {
    t.mock.timers.reset();
  }
});

test("linger socket watcher survives the deferred abort error from a real ws connect timeout", async () => {
  const require = createRequire(import.meta.url);
  const { WebSocket } = require("ws") as {
    WebSocket: new (url: string) => EventEmitter & { terminate(): void };
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // Accept TCP but never answer the WebSocket upgrade handshake.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/ws`);
  const tracker = watchLingerSocket(ws, { timeoutMs: 50 });
  try {
    await assert.rejects(() => tracker.opened, /did not open within 50ms/);
    await tracker.waitClosed(200);
    assert.equal(tracker.error, null, "intentional abort error is ignored");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(tracker.detached, true);
    assert.equal(ws.listenerCount("error"), 0);
    assert.equal(ws.listenerCount("close"), 0);
  } finally {
    tracker.detach();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

class DeferredAbortSocket extends FakeLingerSocket {
  override terminate(): void {
    this.terminated += 1;
    process.nextTick(() => {
      this.emit("error", new Error("WebSocket was closed before the connection was established"));
      this.emit("close", 1006, "");
    });
  }
}

test("linger socket watcher keeps the error listener through a pre-open terminate abort", async () => {
  const ws = new DeferredAbortSocket();
  const tracker = watchLingerSocket(ws, { timeoutMs: 100 });
  const opening = tracker.opened;
  ws.emit("error", new Error("refused"));
  await assert.rejects(() => opening, /error before open: refused/);
  await tracker.waitClosed(100);
  assert.equal(tracker.error, null, "intentional abort error is ignored");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tracker.detached, true);
  assert.equal(ws.listenerCount("error"), 0);
});

