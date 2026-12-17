/**
 * Small no-framework load/soak probe for a running hub.
 *
 *   HUB_TOKEN=... npm run test:load   (HUB_URL defaults to http://127.0.0.1:8787)
 *
 * Environment:
 *   LOAD_DURATION_SEC (default 15), LOAD_CONCURRENCY (default 4),
 *   LOAD_WS_CLIENTS (default 2), LOAD_WS_PING_MS (default 1000),
 *   LOAD_MAX_ERROR_RATE (default 0.01), LOAD_MAX_P95_MS (default 2000, 0 disables the p95 gate).
 * Covers authenticated GET /api/state and WebSocket state + tagged ping/pong RTT.
 * Invalid configuration exits 2; missing samples or unexpected closes fail the probe.
 */
import { WebSocket } from "ws";
import { ConfigError, evaluateLoad, parseConfig, summarize } from "./load-test-lib.mjs";

let config;
try {
  config = parseConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`Invalid configuration: ${error.message}`);
    process.exit(2);
  }
  throw error;
}

const { baseUrl, token, durationMs, concurrency, wsClients, wsPingMs, maxErrorRate, maxP95Ms } = config;
const auth = { authorization: `Bearer ${token}` };
const httpLatencies = [];
const wsConnectMs = [];
const wsPingLatencies = [];
let httpRequests = 0;
let httpErrors = 0;
let httpBytes = 0;
let wsMessages = 0;
let wsErrors = 0;
let wsAttempts = 0;
let wsConnected = 0;
let wsAnswered = 0;
let wsPingsSent = 0;
let wsPongs = 0;
let wsUnexpectedCloses = 0;
let wsMissedPings = 0;
const errorSamples = [];
const recordError = (label, error) => {
  if (errorSamples.length < 5) errorSamples.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
};

const startedAt = Date.now();
const deadlineAt = startedAt + durationMs;
const runAbort = new AbortController();
const socketControls = [];
let deadlineTimer;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createSocket(index) {
  return new Promise((resolveSocket) => {
    const started = performance.now();
    const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/api/ws`, { headers: auth });
    wsAttempts++;
    let connected = false;
    let finishing = false;
    let closed = false;
    let pingTimer = null;
    let pongTimer = null;
    let closeTimer = null;
    let inFlight = null;
    let pingSeq = 0;
    let answered = false;

    const clearPingTimers = () => {
      if (pingTimer) clearTimeout(pingTimer);
      if (pongTimer) clearTimeout(pongTimer);
      pingTimer = null;
      pongTimer = null;
    };
    const schedulePing = (delay) => {
      if (pingTimer) clearTimeout(pingTimer);
      pingTimer = null;
      if (finishing || closed || !connected) return;
      const due = Date.now() + delay;
      // Do not start a ping that would be cut off by the run deadline.
      if (due >= deadlineAt - 50) return;
      pingTimer = setTimeout(() => {
        pingTimer = null;
        sendPing();
      }, Math.max(0, due - Date.now()));
    };
    const sendPing = () => {
      if (finishing || closed || !connected || inFlight) return;
      if (Date.now() >= deadlineAt - 50) return;
      const id = `${index}-${++pingSeq}`;
      wsPingsSent++;
      wsAttempts++;
      inFlight = { id, at: performance.now() };
      try {
        ws.send(JSON.stringify({ t: "ping", id }));
      } catch (error) {
        inFlight = null;
        wsErrors++;
        recordError("ws-send", error);
        schedulePing(wsPingMs);
        return;
      }
      const wait = Math.max(1, Math.min(5000, deadlineAt - Date.now()));
      pongTimer = setTimeout(() => {
        if (!inFlight || inFlight.id !== id) return;
        pongTimer = null;
        inFlight = null;
        wsMissedPings++;
        wsErrors++;
        recordError("ws-pong", new Error(`no pong for ${id} within ${wait}ms`));
        schedulePing(wsPingMs);
      }, wait);
    };
    const close = () => {
      if (finishing || closed) return;
      finishing = true;
      clearPingTimers();
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(1000, "load test finished");
        } catch {
          try {
            ws.terminate();
          } catch {
            /* already closed */
          }
        }
        closeTimer = setTimeout(() => {
          closeTimer = null;
          try {
            ws.terminate();
          } catch {
            /* already closed */
          }
        }, 1000);
      }
    };
    socketControls.push({ close });

    ws.on("open", () => {
      if (finishing || Date.now() >= deadlineAt) {
        close();
        return;
      }
      connected = true;
      wsConnected++;
      wsConnectMs.push(performance.now() - started);
      schedulePing(0);
    });
    ws.on("message", (raw) => {
      wsMessages++;
      let message;
      try {
        message = JSON.parse(String(raw));
      } catch {
        wsErrors++;
        recordError("ws-parse", new Error("invalid JSON"));
        return;
      }
      if (message?.t !== "pong") return;
      if (!inFlight) {
        wsErrors++;
        recordError("ws-pong", new Error(`unexpected pong ${String(message.id ?? "")}`));
        return;
      }
      if (message.id !== inFlight.id) {
        wsErrors++;
        recordError("ws-pong", new Error(`pong id ${String(message.id)} did not match ${inFlight.id}`));
        return;
      }
      const latency = performance.now() - inFlight.at;
      inFlight = null;
      if (pongTimer) clearTimeout(pongTimer);
      pongTimer = null;
      wsPongs++;
      wsPingLatencies.push(latency);
      if (!answered) {
        answered = true;
        wsAnswered++;
      }
      schedulePing(wsPingMs);
    });
    ws.on("error", (error) => {
      if (finishing) return;
      wsErrors++;
      recordError("ws", error);
    });
    ws.on("close", (code) => {
      const expected = finishing;
      connected = false;
      clearPingTimers();
      if (closeTimer) clearTimeout(closeTimer);
      closeTimer = null;
      if (!expected) {
        wsUnexpectedCloses++;
        wsErrors++;
        recordError("ws-close", new Error(`closed unexpectedly with code ${code}`));
      }
      if (inFlight) {
        wsMissedPings++;
        wsErrors++;
        recordError("ws-pong", new Error(`ping ${inFlight.id} was not answered before close`));
        inFlight = null;
      }
      if (!closed) {
        closed = true;
        resolveSocket();
      }
    });
  });
}

const workers = Array.from({ length: concurrency }, async () => {
  while (Date.now() < deadlineAt && !runAbort.signal.aborted) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) break;
    const started = performance.now();
    const requestAbort = new AbortController();
    const onRunAbort = () => requestAbort.abort(runAbort.signal.reason);
    if (runAbort.signal.aborted) onRunAbort();
    else runAbort.signal.addEventListener("abort", onRunAbort, { once: true });
    const requestTimer =
      remaining > 5000
        ? setTimeout(() => requestAbort.abort(new Error("request timed out after 5000ms")), 5000)
        : null;
    try {
      const response = await fetch(`${baseUrl}/api/state`, { headers: auth, signal: requestAbort.signal });
      const body = await response.arrayBuffer();
      if (runAbort.signal.aborted || Date.now() >= deadlineAt) break;
      httpBytes += body.byteLength;
      httpRequests++;
      httpLatencies.push(performance.now() - started);
      if (!response.ok) {
        httpErrors++;
        recordError("http", new Error(`status ${response.status}`));
      }
    } catch (error) {
      if (runAbort.signal.aborted || Date.now() >= deadlineAt) break;
      httpRequests++;
      httpErrors++;
      recordError("http", error);
    } finally {
      if (requestTimer) clearTimeout(requestTimer);
      runAbort.signal.removeEventListener("abort", onRunAbort);
    }
    const pause = Math.min(25, deadlineAt - Date.now());
    if (pause > 0 && !runAbort.signal.aborted) await sleep(pause);
  }
});

const sockets = Array.from({ length: wsClients }, (_, index) => createSocket(index));
deadlineTimer = setTimeout(() => {
  if (!runAbort.signal.aborted) runAbort.abort(new Error("load test deadline reached"));
  for (const control of socketControls) control.close();
}, Math.max(0, deadlineAt - Date.now()));

try {
  await Promise.all([Promise.all(workers), Promise.all(sockets)]);
} finally {
  if (deadlineTimer) clearTimeout(deadlineTimer);
  if (!runAbort.signal.aborted) runAbort.abort(new Error("load test ended"));
  for (const control of socketControls) control.close();
}

const elapsedMs = Date.now() - startedAt;
const httpErrorRate = httpRequests ? httpErrors / httpRequests : 0;
const wsErrorRate = wsAttempts ? wsErrors / wsAttempts : 0;
const result = {
  target: config.target,
  durationSec: config.durationSec,
  elapsedMs,
  http: {
    requests: httpRequests,
    errors: httpErrors,
    errorRate: Number(httpErrorRate.toFixed(4)),
    bytes: httpBytes,
    latencyMs: summarize(httpLatencies),
  },
  ws: {
    clients: wsClients,
    connected: wsConnected,
    answered: wsAnswered,
    messages: wsMessages,
    errors: wsErrors,
    attempts: wsAttempts,
    errorRate: Number(wsErrorRate.toFixed(4)),
    unexpectedCloses: wsUnexpectedCloses,
    pingsSent: wsPingsSent,
    pongs: wsPongs,
    missedPings: wsMissedPings,
    connectMs: summarize(wsConnectMs),
    pingRttMs: summarize(wsPingLatencies),
  },
  thresholds: { maxErrorRate, maxP95Ms },
  errorSamples,
};
const outcome = evaluateLoad(result, config);
result.failures = outcome.reasons;
console.log(JSON.stringify(result, null, 2));
process.exit(outcome.failed ? 1 : 0);
