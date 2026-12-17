/**
 * Small no-framework load/soak probe for a running hub.
 *
 *   HUB_URL=http://127.0.0.1:8787 HUB_TOKEN=... npm run test:load
 *
 * Environment:
 *   LOAD_DURATION_SEC (default 15), LOAD_CONCURRENCY (default 4),
 *   LOAD_WS_CLIENTS (default 2), LOAD_WS_PING_MS (default 1000),
 *   LOAD_MAX_ERROR_RATE (default 0.01), LOAD_MAX_P95_MS (default 2000).
 * Covers authenticated GET /api/state and WebSocket state + ping/pong RTT.
 */
import { WebSocket } from "ws";

const base = (process.env.HUB_URL ?? "http://127.0.0.1:8787").replace(/\/$/, "");
const token = process.env.HUB_TOKEN;
if (!token) {
  console.error("HUB_TOKEN is required");
  process.exit(2);
}
const durationMs = Number(process.env.LOAD_DURATION_SEC ?? 15) * 1000;
const concurrency = Math.max(1, Number(process.env.LOAD_CONCURRENCY ?? 4));
const wsClients = Math.max(0, Number(process.env.LOAD_WS_CLIENTS ?? 2));
const wsPingMs = Math.max(100, Number(process.env.LOAD_WS_PING_MS ?? 1000));
const maxErrorRate = Number(process.env.LOAD_MAX_ERROR_RATE ?? 0.01);
const maxP95 = Number(process.env.LOAD_MAX_P95_MS ?? 2000);
const auth = { authorization: `Bearer ${token}` };

const httpLatencies = [];
const wsConnectMs = [];
const wsPingLatencies = [];
let httpRequests = 0;
let httpErrors = 0;
let httpBytes = 0;
let wsMessages = 0;
let wsErrors = 0;
const errorSamples = [];
const recordError = (label, error) => {
  if (errorSamples.length < 5) errorSamples.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
};

const deadline = Date.now() + durationMs;
const workers = Array.from({ length: concurrency }, async () => {
  while (Date.now() < deadline) {
    const started = performance.now();
    try {
      const response = await fetch(`${base}/api/state`, { headers: auth, signal: AbortSignal.timeout(5000) });
      const body = await response.arrayBuffer();
      httpBytes += body.byteLength;
      httpRequests++;
      httpLatencies.push(performance.now() - started);
      if (!response.ok) {
        httpErrors++;
        recordError("http", new Error(`status ${response.status}`));
      }
    } catch (error) {
      httpRequests++;
      httpErrors++;
      recordError("http", error);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
});

const sockets = Array.from({ length: wsClients }, () => new Promise((resolve) => {
  const started = performance.now();
  const ws = new WebSocket(`${base.replace(/^http/i, "ws")}/api/ws`, { headers: auth });
  let connected = false;
  let pingStarted = 0;
  const timer = setInterval(() => {
    if (!connected) return;
    pingStarted = performance.now();
    try {
      ws.send(JSON.stringify({ t: "ping" }));
    } catch (error) {
      wsErrors++;
      recordError("ws-send", error);
    }
  }, wsPingMs);
  const close = () => {
    clearInterval(timer);
    try {
      ws.close();
    } catch {
      /* already closed */
    }
    resolve();
  };
  ws.on("open", () => {
    connected = true;
    wsConnectMs.push(performance.now() - started);
  });
  ws.on("message", (raw) => {
    wsMessages++;
    try {
      const message = JSON.parse(String(raw));
      if (message.t === "pong" && pingStarted) wsPingLatencies.push(performance.now() - pingStarted);
    } catch {
      wsErrors++;
      recordError("ws-parse", new Error("invalid JSON"));
    }
  });
  ws.on("error", (error) => {
    wsErrors++;
    recordError("ws", error);
  });
  ws.on("close", () => {
    connected = false;
    clearInterval(timer);
    resolve();
  });
  setTimeout(close, Math.max(0, deadline - Date.now()));
  setTimeout(close, durationMs);
}));

await Promise.all(workers);
await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));
// Let timed closing sockets finish; the close() timers already fired at the deadline.
await Promise.race([Promise.all(sockets), new Promise((r) => setTimeout(r, 2000))]);

const percentile = (values, p) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] * 10) / 10;
};
const summarize = (values) => ({
  count: values.length,
  p50: percentile(values, 50),
  p95: percentile(values, 95),
  p99: percentile(values, 99),
  max: percentile(values, 100),
});
const httpErrorRate = httpRequests ? httpErrors / httpRequests : 0;
const wsErrorRate = wsMessages || wsErrors ? wsErrors / Math.max(1, wsMessages + wsErrors) : 0;
const result = {
  target: base,
  durationSec: durationMs / 1000,
  http: { requests: httpRequests, errors: httpErrors, errorRate: Number(httpErrorRate.toFixed(4)), bytes: httpBytes, latencyMs: summarize(httpLatencies) },
  ws: { clients: wsClients, messages: wsMessages, errors: wsErrors, errorRate: Number(wsErrorRate.toFixed(4)), connectMs: summarize(wsConnectMs), pingRttMs: summarize(wsPingLatencies) },
  thresholds: { maxErrorRate, maxP95Ms: maxP95 },
  errorSamples,
};
console.log(JSON.stringify(result, null, 2));
const failed =
  httpErrors / Math.max(1, httpRequests) > maxErrorRate ||
  (maxP95 > 0 && (summarize(httpLatencies).p95 ?? 0) > maxP95) ||
  wsErrors > 0;
process.exit(failed ? 1 : 0);
