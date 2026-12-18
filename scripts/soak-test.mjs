/**
 * Nightly/local soak probe: starts a throwaway hub from dist-server, runs HTTP + WebSocket
 * traffic, and checks for memory, file-descriptor and WebSocket leaks. Also checks graceful SIGTERM.
 *
 *   npm run build && npm run test:soak
 *
 * Requires Linux with a readable /proc/<pid>/fd (FD leak checks) and POSIX SIGTERM handling.
 * Environment:
 *   SOAK_DURATION_SEC (default 60, >= 1), SOAK_CONCURRENCY (default 4, integer >= 1),
 *   SOAK_WS_CLIENTS (default 2, integer >= 0; 0 runs HTTP-only),
 *   SOAK_MAX_HEAP_GROWTH_MB (default 64), SOAK_MAX_RSS_GROWTH_MB (default 128),
 *   SOAK_MAX_FD_GROWTH (default 32). Invalid configuration exits 2 before creating temp files.
 */
import { spawn } from "node:child_process";
import { accessSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { WebSocket } from "ws";
import { ConfigError, buildChildEnv, evaluateSoak, parseConfig, parseMetrics, watchLingerSocket } from "./soak-test-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "soak-token-0123456789-abcdef";
const READY_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const SIGKILL_WAIT_MS = 5_000;
const HTTP_REQUEST_TIMEOUT_MS = 5_000;
const METRICS_TIMEOUT_MS = 5_000;
const WS_CONNECT_TIMEOUT_MS = 5_000;
const WS_CLOSE_TIMEOUT_MS = 1_000;
const WS_PING_INTERVAL_MS = 500;
const WS_PING_TIMEOUT_MS = 2_000;
const DRAIN_TIMEOUT_MS = 2_000;
const MAX_START_ATTEMPTS = 3;
const MAX_ERROR_SAMPLES = 5;
const MAX_LOG_CHARS = 8_000;
const WATCHDOG_OVERHEAD_MS = 60_000;

const errorMessage = (error) => (error instanceof Error ? error.message : typeof error === "string" ? error : String(error));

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

if (process.platform !== "linux") {
  console.error(`Unsupported platform: soak test requires Linux with /proc/<pid>/fd and POSIX SIGTERM; got ${process.platform}`);
  process.exit(2);
}
try {
  accessSync("/proc/self/fd");
  readdirSync("/proc/self/fd");
} catch (error) {
  console.error(`Unsupported environment: /proc/self/fd is not readable (${errorMessage(error)})`);
  process.exit(2);
}
const serverEntry = join(root, "dist-server", "server", "index.js");
if (!existsSync(serverEntry)) {
  console.error(`Missing ${serverEntry}; run npm run build first`);
  process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "hub-soak-"));
const auth = { authorization: `Bearer ${TOKEN}` };
const appendTail = (current, chunk) => (current + chunk).slice(-MAX_LOG_CHARS);
const round1 = (value) => Math.round(value * 10) / 10;

let hubHandle = null;
let hubActive = false;
let shutdownRequested = false;
let hubStop = null;
let cleanupPromise = null;
const cleanupErrors = [];
const fatalReasons = [];
const errorSamples = [];
const samplingErrorSamples = [];
const socketControls = [];
const runAbort = new AbortController();
let watchdogTimer = null;
let watchdogKillTimer = null;
let watchdogFired = false;
let exiting = false;
let signalReceived = null;

function recordError(target, label, error) {
  target.push(`${label}: ${errorMessage(error)}`);
  if (target.length > MAX_ERROR_SAMPLES) target.shift();
}

function delay(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    let timer;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function abortRun(reason) {
  if (!runAbort.signal.aborted) runAbort.abort(reason instanceof Error ? reason : new Error(String(reason)));
  for (const control of socketControls) control.close();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      if (!Number.isInteger(port)) {
        server.close();
        reject(new Error("could not determine a free TCP port"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function startHub(port) {
  const dataDir = join(tmp, "data");
  const child = spawn(process.execPath, ["dist-server/server/index.js"], {
    cwd: root,
    env: buildChildEnv({ env: process.env, port, dataDir, webDir: join(root, "dist-web"), token: TOKEN }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let spawnError = null;
  let exitInfo = null;
  let exitedAt = null;
  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const settle = (info) => {
    if (exitInfo) return;
    exitInfo = info;
    exitedAt = Date.now();
    resolveExit(info);
  };
  child.stdout?.on("data", (chunk) => {
    stdout = appendTail(stdout, chunk.toString("utf8"));
  });
  child.stderr?.on("data", (chunk) => {
    stderr = appendTail(stderr, chunk.toString("utf8"));
  });
  child.once("error", (error) => {
    spawnError = error;
    if (child.pid === undefined) settle({ code: null, signal: null, error: errorMessage(error) });
  });
  const handle = {
    child,
    port,
    base: `http://127.0.0.1:${port}`,
    exitPromise,
    getExitInfo: () => exitInfo,
    getExitedAt: () => exitedAt,
    getSpawnError: () => spawnError,
    logs: () => ({ stdout, stderr }),
  };
  child.once("exit", (code, signal) => {
    settle({ code, signal });
    if (hubHandle === handle && hubActive && !shutdownRequested) {
      fatalReasons.push(`throwaway hub exited unexpectedly during soak (code=${String(code)}, signal=${String(signal)})`);
      abortRun(new Error("throwaway hub exited unexpectedly"));
    }
  });
  return handle;
}

async function waitForExit(exitPromise, ms) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms);
  });
  try {
    const result = await Promise.race([exitPromise.then((info) => ({ timedOut: false, info })), timeout]);
    return result;
  } finally {
    clearTimeout(timer);
  }
}

async function stopHubProcess(handle) {
  if (!handle) return null;
  const existing = handle.getExitInfo();
  if (existing) return { ...existing, timedOut: false, forcedKill: false };
  const spawnError = handle.getSpawnError();
  if (spawnError && handle.child.pid === undefined) {
    return { code: null, signal: null, error: errorMessage(spawnError), timedOut: false, forcedKill: false };
  }
  let killError = null;
  try {
    if (!handle.child.kill("SIGTERM")) killError = "hub process was already gone before SIGTERM";
  } catch (error) {
    killError = errorMessage(error);
  }
  const graceful = await waitForExit(handle.exitPromise, SHUTDOWN_TIMEOUT_MS);
  if (!graceful.timedOut) {
    return { ...graceful.info, timedOut: false, forcedKill: false, ...(killError ? { killError } : {}) };
  }
  try {
    if (!handle.child.kill("SIGKILL")) killError = killError ?? "hub process was already gone before SIGKILL";
  } catch (error) {
    killError = errorMessage(error);
  }
  const killed = await waitForExit(handle.exitPromise, SIGKILL_WAIT_MS);
  if (killed.timedOut) {
    const latest = handle.getExitInfo();
    return {
      code: latest?.code ?? null,
      signal: latest?.signal ?? null,
      timedOut: true,
      forcedKill: true,
      postKillTimedOut: true,
      ...(killError ? { killError } : {}),
    };
  }
  return { ...killed.info, timedOut: true, forcedKill: true, ...(killError ? { killError } : {}) };
}

function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = (async () => {
    shutdownRequested = true;
    if (!runAbort.signal.aborted) runAbort.abort(new Error("soak cleanup"));
    for (const control of socketControls) control.close();
    if (hubHandle) {
      hubStop = await stopHubProcess(hubHandle);
      hubActive = false;
      if (hubStop?.postKillTimedOut) cleanupErrors.push("throwaway hub did not exit after SIGKILL");
      if (hubStop?.killError) cleanupErrors.push(`error signalling throwaway hub: ${hubStop.killError}`);
    }
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      cleanupErrors.push(`failed to remove temp directory: ${errorMessage(error)}`);
    }
  })();
  return cleanupPromise;
}

async function terminate(kind, detail, exitCode) {
  if (exiting) {
    // A second signal or a fatal error while cleaning up escalates to SIGKILL so we do not hang.
    if (hubHandle?.child?.pid !== undefined && !hubHandle.getExitInfo()) {
      try {
        hubHandle.child.kill("SIGKILL");
      } catch (error) {
        console.error(`failed to escalate to SIGKILL: ${errorMessage(error)}`);
      }
    }
    return;
  }
  exiting = true;
  if (kind === "fatal") fatalReasons.push(detail);
  abortRun(new Error(detail));
  try {
    await cleanup();
  } catch (error) {
    console.error(`cleanup failed: ${errorMessage(error)}`);
  }
  console.error(detail);
  for (const cleanupError of cleanupErrors) console.error(`cleanup: ${cleanupError}`);
  process.exit(exitCode);
}

const handleSignal = (signal, code) => {
  signalReceived = signal;
  void terminate("signal", `soak interrupted by ${signal}`, code);
};
process.on("SIGINT", () => handleSignal("SIGINT", 130));
process.on("SIGTERM", () => handleSignal("SIGTERM", 143));
process.on("uncaughtException", (error) => {
  void terminate("fatal", `uncaughtException: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`, 1);
});
process.on("unhandledRejection", (reason) => {
  void terminate("fatal", `unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`, 1);
});

watchdogTimer = setTimeout(() => {
  watchdogFired = true;
  const message = `soak watchdog timed out after ${config.durationMs + WATCHDOG_OVERHEAD_MS}ms`;
  fatalReasons.push(message);
  abortRun(new Error(message));
  // If an unexpected await never settles, force cleanup/exit after a bounded grace period.
  watchdogKillTimer = setTimeout(() => {
    void terminate("fatal", `${message}; forcing exit`, 1);
  }, 15_000);
}, config.durationMs + WATCHDOG_OVERHEAD_MS);

function warmupWebSocket(base, signal) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/ws`, { headers: auth });
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => {
      if (ws.readyState !== WebSocket.CLOSED) {
        try {
          ws.terminate();
        } catch (error) {
          recordError(errorSamples, "ws-warmup-terminate", error);
        }
      }
      finish(new Error(`soak aborted during WebSocket warmup: ${errorMessage(signal.reason)}`));
    };
    const timer = setTimeout(() => {
      if (ws.readyState !== WebSocket.CLOSED) {
        try {
          ws.terminate();
        } catch (error) {
          recordError(errorSamples, "ws-warmup-terminate", error);
        }
      }
      finish(new Error(`WebSocket warmup did not complete within ${WS_CONNECT_TIMEOUT_MS}ms`));
    }, WS_CONNECT_TIMEOUT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    ws.once("open", () => {
      ws.close(1000, "soak warmup");
    });
    ws.once("close", () => finish());
    ws.once("error", (error) => {
      recordError(errorSamples, "ws-warmup", error);
      finish(error);
    });
  });
}

async function waitForReady(handle, signal) {
  const deadline = performance.now() + READY_TIMEOUT_MS;
  while (performance.now() < deadline) {
    if (signal.aborted) throw new Error(`soak aborted before hub ready: ${errorMessage(signal.reason)}`);
    const spawnError = handle.getSpawnError();
    if (spawnError) throw new Error(`failed to spawn throwaway hub: ${errorMessage(spawnError)}`);
    const exit = handle.getExitInfo();
    if (exit) {
      throw new Error(
        `throwaway hub exited before ready (code=${String(exit.code)}, signal=${String(exit.signal)}${exit.error ? `, error=${exit.error}` : ""})`,
      );
    }
    try {
      const response = await fetch(`${handle.base}/readyz`, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
      });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      if (signal.aborted) throw new Error(`soak aborted before hub ready: ${errorMessage(signal.reason)}`);
      // Startup 503s and connection refusals are expected until the hub is listening and storage-ready.
    }
    await Promise.race([delay(100, signal), handle.exitPromise]);
  }
  throw new Error(`throwaway hub did not become ready within ${READY_TIMEOUT_MS}ms`);
}

function fdCount(pid) {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("throwaway hub pid is unavailable for FD counting");
  try {
    return readdirSync(`/proc/${pid}/fd`).length;
  } catch (error) {
    throw new Error(`failed to read /proc/${pid}/fd: ${errorMessage(error)}`, { cause: error });
  }
}

function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchMetrics(base, allowAbsentWs, signal) {
  const response = await fetch(`${base}/api/metrics`, { headers: auth, signal: withTimeout(signal, METRICS_TIMEOUT_MS) });
  const text = await response.text();
  if (!response.ok) throw new Error(`metrics endpoint returned HTTP ${response.status}`);
  return parseMetrics(text, { allowAbsentWs });
}

async function readStableMetrics(base, allowAbsentWs, signal) {
  const reads = [];
  for (let i = 0; i < 3; i++) {
    reads.push(await fetchMetrics(base, allowAbsentWs, signal));
    if (i < 2) await delay(50, signal);
  }
  const median = (key) => [...reads.map((read) => read[key])].sort((a, b) => a - b)[1];
  return { rss: median("rss"), heap: median("heap"), ws: reads[reads.length - 1].ws };
}

let completedResult = null;
let linger = null;
let lingerExpected = false;
let lingerClose = null;
try {
  let readyHandle = null;
  for (let attempt = 1; attempt <= MAX_START_ATTEMPTS; attempt++) {
    const port = await freePort();
    const handle = startHub(port);
    hubHandle = handle;
    try {
      await waitForReady(handle, runAbort.signal);
      readyHandle = handle;
      break;
    } catch (error) {
      const logs = handle.logs();
      const portConflict = /EADDRINUSE/i.test(`${logs.stderr}\n${logs.stdout}`);
      await stopHubProcess(handle);
      if (portConflict && attempt < MAX_START_ATTEMPTS) {
        hubHandle = null;
        continue;
      }
      const exit = handle.getExitInfo();
      const exitText = exit ? `code=${String(exit.code)}, signal=${String(exit.signal)}` : "still running";
      throw new Error(
        `${errorMessage(error)} (${exitText}; hub stderr: ${logs.stderr.trim() || "<empty>"}; hub stdout: ${logs.stdout.trim() || "<empty>"})`,
      );
    }
  }
  if (!readyHandle) throw new Error("could not start throwaway hub after retries");
  hubHandle = readyHandle;
  hubActive = true;
  const base = readyHandle.base;
  const allowAbsentWs = config.wsClients === 0;

  // Warm the same keep-alive pool shape as the measured workers before taking the baseline.
  for (let round = 0; round < 2; round++) {
    await Promise.all(
      Array.from({ length: config.concurrency }, async () => {
        const response = await fetch(`${base}/api/state`, { headers: auth, signal: withTimeout(runAbort.signal, HTTP_REQUEST_TIMEOUT_MS) });
        await response.arrayBuffer();
        if (!response.ok) throw new Error(`warmup /api/state returned HTTP ${response.status}`);
      }),
    );
  }
  if (config.wsClients > 0) await warmupWebSocket(base, runAbort.signal);
  await delay(100, runAbort.signal);

  const before = await readStableMetrics(base, allowAbsentWs, runAbort.signal);
  const fdsBefore = fdCount(readyHandle.child.pid);
  const samples = [];
  let httpRequests = 0;
  let httpErrors = 0;
  let httpBytes = 0;
  let wsConnected = 0;
  let wsAnswered = 0;
  let wsPings = 0;
  let wsPongs = 0;
  let wsMissedPings = 0;
  let wsErrors = 0;
  let wsUnexpectedCloses = 0;
  let wsConnectTimeouts = 0;
  let wsCloseTimeouts = 0;
  let samplerErrors = 0;
  let samplerTimer = null;
  let samplerStopped = false;
  let samplerInFlight = null;
  let deadlineTimer = null;

  const startedAt = performance.now();
  const deadlineAt = startedAt + config.durationMs;

  const workers = Array.from({ length: config.concurrency }, async () => {
    while (!runAbort.signal.aborted && performance.now() < deadlineAt) {
      const requestAbort = new AbortController();
      const onRunAbort = () => requestAbort.abort(runAbort.signal.reason);
      if (runAbort.signal.aborted) onRunAbort();
      else runAbort.signal.addEventListener("abort", onRunAbort, { once: true });
      const requestTimer = setTimeout(
        () => requestAbort.abort(new Error(`HTTP request timed out after ${HTTP_REQUEST_TIMEOUT_MS}ms`)),
        HTTP_REQUEST_TIMEOUT_MS,
      );
      try {
        // Once the deadline passes no new requests start, but in-flight requests are allowed to
        // settle so the server never sees an aborted half-written response on the normal path.
        const response = await fetch(`${base}/api/state`, { headers: auth, signal: requestAbort.signal });
        const body = await response.arrayBuffer();
        if (runAbort.signal.aborted) break;
        httpBytes += body.byteLength;
        httpRequests++;
        if (!response.ok) {
          httpErrors++;
          recordError(errorSamples, "http", new Error(`status ${response.status}`));
        }
      } catch (error) {
        if (runAbort.signal.aborted) break;
        httpRequests++;
        httpErrors++;
        recordError(errorSamples, "http", error);
      } finally {
        clearTimeout(requestTimer);
        runAbort.signal.removeEventListener("abort", onRunAbort);
      }
      const pause = Math.min(20, deadlineAt - performance.now());
      if (pause > 0 && !runAbort.signal.aborted) await delay(pause, runAbort.signal);
    }
  });

  const createSocket = (index) =>
    new Promise((resolveSocket) => {
      const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/ws`, { headers: auth });
      let connected = false;
      let finishing = false;
      let closed = false;
      let pingTimer = null;
      let pongTimer = null;
      let closeTimer = null;
      let connectTimer = null;
      let inFlight = null;
      let pingSeq = 0;
      let answered = false;

      const clearConnectTimer = () => {
        if (connectTimer) clearTimeout(connectTimer);
        connectTimer = null;
      };
      const clearPingTimers = () => {
        if (pingTimer) clearTimeout(pingTimer);
        if (pongTimer) clearTimeout(pongTimer);
        pingTimer = null;
        pongTimer = null;
      };
      const clearCloseTimer = () => {
        if (closeTimer) clearTimeout(closeTimer);
        closeTimer = null;
      };
      const schedulePing = (wait) => {
        if (pingTimer) clearTimeout(pingTimer);
        pingTimer = null;
        if (finishing || closed || !connected) return;
        const due = performance.now() + wait;
        if (due >= deadlineAt - 100) return;
        pingTimer = setTimeout(() => {
          pingTimer = null;
          sendPing();
        }, Math.max(0, due - performance.now()));
      };
      const sendPing = () => {
        if (finishing || closed || !connected || inFlight) return;
        const remaining = deadlineAt - performance.now();
        if (remaining <= 100) return;
        const id = `${index}-${++pingSeq}`;
        wsPings++;
        inFlight = { id };
        try {
          ws.send(JSON.stringify({ t: "ping", id }));
        } catch (error) {
          inFlight = null;
          wsErrors++;
          recordError(errorSamples, "ws-send", error);
          schedulePing(WS_PING_INTERVAL_MS);
          return;
        }
        const wait = Math.max(1, Math.min(WS_PING_TIMEOUT_MS, remaining));
        pongTimer = setTimeout(() => {
          if (!inFlight || inFlight.id !== id) return;
          pongTimer = null;
          if (finishing || closed) return;
          const missing = inFlight;
          inFlight = null;
          if (performance.now() >= deadlineAt - 20) return;
          wsMissedPings++;
          wsErrors++;
          recordError(errorSamples, "ws-pong", new Error(`no pong for ${missing.id} within ${wait}ms`));
          schedulePing(WS_PING_INTERVAL_MS);
        }, wait);
      };
      const close = () => {
        if (finishing || closed) return;
        finishing = true;
        clearConnectTimer();
        clearPingTimers();
        if (ws.readyState === WebSocket.CLOSED) return;
        try {
          if (ws.readyState === WebSocket.OPEN) ws.close(1000, "soak finished");
          else if (ws.readyState === WebSocket.CONNECTING) ws.terminate();
        } catch (error) {
          recordError(errorSamples, "ws-close", error);
          try {
            ws.terminate();
          } catch (terminateError) {
            recordError(errorSamples, "ws-terminate", terminateError);
          }
        }
        closeTimer = setTimeout(() => {
          closeTimer = null;
          wsCloseTimeouts++;
          wsErrors++;
          recordError(errorSamples, "ws-close", new Error(`socket did not close within ${WS_CLOSE_TIMEOUT_MS}ms; terminated`));
          try {
            ws.terminate();
          } catch (error) {
            recordError(errorSamples, "ws-terminate", error);
          }
        }, WS_CLOSE_TIMEOUT_MS);
      };
      socketControls.push({ close });

      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (connected || finishing || closed) return;
        finishing = true;
        wsConnectTimeouts++;
        wsErrors++;
        recordError(errorSamples, "ws-connect", new Error(`no WebSocket open within ${WS_CONNECT_TIMEOUT_MS}ms`));
        clearPingTimers();
        try {
          ws.terminate();
        } catch (error) {
          recordError(errorSamples, "ws-terminate", error);
        }
      }, Math.max(1, Math.min(WS_CONNECT_TIMEOUT_MS, deadlineAt - performance.now())));

      ws.on("open", () => {
        clearConnectTimer();
        if (finishing || closed || performance.now() >= deadlineAt) {
          close();
          return;
        }
        connected = true;
        wsConnected++;
        schedulePing(0);
      });
      ws.on("message", (raw) => {
        let message;
        try {
          message = JSON.parse(String(raw));
        } catch (error) {
          wsErrors++;
          recordError(errorSamples, "ws-parse", error);
          return;
        }
        if (message?.t !== "pong") return;
        if (!inFlight) {
          wsErrors++;
          recordError(errorSamples, "ws-pong", new Error(`unexpected pong ${String(message.id ?? "")}`));
          return;
        }
        if (message.id !== inFlight.id) {
          wsErrors++;
          recordError(errorSamples, "ws-pong", new Error(`pong id ${String(message.id)} did not match ${inFlight.id}`));
          return;
        }
        inFlight = null;
        if (pongTimer) clearTimeout(pongTimer);
        pongTimer = null;
        wsPongs++;
        if (!answered) {
          answered = true;
          wsAnswered++;
        }
        schedulePing(WS_PING_INTERVAL_MS);
      });
      ws.on("error", (error) => {
        if (finishing || closed) return;
        wsErrors++;
        recordError(errorSamples, "ws", error);
      });
      ws.on("close", (code) => {
        const expected = finishing;
        connected = false;
        clearConnectTimer();
        clearPingTimers();
        clearCloseTimer();
        if (!expected) {
          wsUnexpectedCloses++;
          wsErrors++;
          recordError(errorSamples, "ws-close", new Error(`closed unexpectedly with code ${code}`));
        }
        if (inFlight) {
          if (!expected) {
            wsMissedPings++;
            wsErrors++;
            recordError(errorSamples, "ws-pong", new Error(`ping ${inFlight.id} was not answered before close`));
          }
          inFlight = null;
        }
        if (!closed) {
          closed = true;
          resolveSocket();
        }
      });
    });

  const sockets = Array.from({ length: config.wsClients }, (_, index) => createSocket(index));

  const samplerIntervalMs = Math.max(200, Math.min(5_000, Math.floor(config.durationMs / 4)));
  const sampleMetrics = async () => {
    try {
      const sample = await fetchMetrics(base, allowAbsentWs, runAbort.signal);
      if (!samplerStopped && !runAbort.signal.aborted) {
        samples.push({
          atMs: performance.now() - startedAt,
          heapMb: round1(sample.heap / 1_048_576),
          rssMb: round1(sample.rss / 1_048_576),
          ws: sample.ws,
        });
      }
    } catch (error) {
      if (!runAbort.signal.aborted) {
        samplerErrors++;
        recordError(samplingErrorSamples, "metrics-sample", error);
      }
    }
  };
  const scheduleSample = (waitMs) => {
    if (samplerStopped || runAbort.signal.aborted) return;
    samplerTimer = setTimeout(() => {
      samplerTimer = null;
      if (samplerStopped || runAbort.signal.aborted) return;
      samplerInFlight = sampleMetrics().finally(() => {
        samplerInFlight = null;
        if (!samplerStopped && !runAbort.signal.aborted) scheduleSample(samplerIntervalMs);
      });
    }, waitMs);
  };
  const stopSampling = () => {
    samplerStopped = true;
    if (samplerTimer) clearTimeout(samplerTimer);
    samplerTimer = null;
  };
  scheduleSample(samplerIntervalMs);

  const closeSockets = () => {
    for (const control of socketControls) control.close();
  };
  const stopTrafficAtDeadline = () => {
    deadlineTimer = null;
    const remaining = deadlineAt - performance.now();
    if (remaining > 0) {
      deadlineTimer = setTimeout(stopTrafficAtDeadline, Math.ceil(remaining));
      return;
    }
    // Stop scheduling new samples and close WebSockets, but let in-flight HTTP/metrics
    // responses settle instead of aborting them into half-written server sockets.
    stopSampling();
    closeSockets();
  };
  deadlineTimer = setTimeout(stopTrafficAtDeadline, Math.max(0, Math.ceil(deadlineAt - performance.now())));

  await Promise.all(workers);
  const elapsedMs = performance.now() - startedAt;
  stopSampling();
  if (deadlineTimer) clearTimeout(deadlineTimer);
  deadlineTimer = null;
  closeSockets();
  await Promise.all(sockets);
  if (samplerInFlight) await samplerInFlight;

  // Poll briefly for the server to process socket closes and drain hub_ws_connections.
  let drained = await fetchMetrics(base, allowAbsentWs, undefined);
  const drainDeadline = performance.now() + DRAIN_TIMEOUT_MS;
  while (drained.ws !== 0 && performance.now() < drainDeadline) {
    await delay(100);
    drained = await fetchMetrics(base, allowAbsentWs, undefined);
  }
  const after = await readStableMetrics(base, allowAbsentWs, undefined);
  const fdsAfter = fdCount(readyHandle.child.pid);
  const heapGrowthMb = (after.heap - before.heap) / 1_048_576;
  const rssGrowthMb = (after.rss - before.rss) / 1_048_576;
  const fdGrowth = fdsAfter - fdsBefore;
  completedResult = {
    durationSec: config.durationSec,
    elapsedMs,
    traffic: {
      httpRequests,
      httpErrors,
      httpBytes,
      wsClients: config.wsClients,
      wsConnected,
      wsAnswered,
      wsPings,
      wsPongs,
      wsMissedPings,
      wsErrors,
      wsUnexpectedCloses,
      wsConnectTimeouts,
      wsCloseTimeouts,
    },
    memory: {
      heapBeforeMb: round1(before.heap / 1_048_576),
      heapAfterMb: round1(after.heap / 1_048_576),
      heapGrowthMb,
      rssBeforeMb: round1(before.rss / 1_048_576),
      rssAfterMb: round1(after.rss / 1_048_576),
      rssGrowthMb,
    },
    wsOpenAfterClose: after.ws,
    fdBefore: fdsBefore,
    fdAfter: fdsAfter,
    fdGrowth,
    thresholds: { maxHeapGrowthMb: config.maxHeapGrowthMb, maxRssGrowthMb: config.maxRssGrowthMb, maxFdGrowth: config.maxFdGrowth },
    samples,
    sampling: { count: samples.length, errors: samplerErrors, errorSamples: samplingErrorSamples },
    errorSamples,
  };
  // Keep one WebSocket open through SIGTERM when WS traffic is enabled: graceful shutdown must close it.
  // HTTP-only runs (SOAK_WS_CLIENTS=0) skip this check to preserve the no-WebSocket contract.
  if (config.wsClients > 0) {
    const lingerSocket = new WebSocket(`${base.replace(/^http/, "ws")}/api/ws`, { headers: auth });
    linger = watchLingerSocket(lingerSocket, { timeoutMs: WS_CONNECT_TIMEOUT_MS });
    await linger.opened;
    lingerExpected = true;
  }
} catch (error) {
  fatalReasons.push(`soak failed: ${errorMessage(error)}`);
  recordError(errorSamples, "fatal", error);
}

// Stop any remaining traffic/helpers before shutting down the hub and removing the temp directory.
if (!runAbort.signal.aborted) runAbort.abort(new Error("soak finished"));
for (const control of socketControls) control.close();
await cleanup();
if (linger) {
  if (lingerExpected && !linger.closeInfo) await linger.waitClosed(WS_CLOSE_TIMEOUT_MS);
  if (!linger.closeInfo) linger.terminate();
  const close = linger.closeInfo;
  const hubExitedAt = hubHandle?.getExitedAt?.() ?? null;
  lingerClose = {
    closed: Boolean(close),
    opened: lingerExpected,
    code: close?.code ?? null,
    reason: close?.reason ?? "",
    clean: close?.clean ?? false,
    afterOpenMs: close?.afterOpenMs ?? null,
    closedAt: close?.at ?? null,
    closedBeforeHubExit: close && hubExitedAt !== null ? close.at <= hubExitedAt : null,
    error: linger.error,
    terminateError: linger.terminateError,
  };
  linger.detach();
}
if (watchdogTimer) {
  clearTimeout(watchdogTimer);
  watchdogTimer = null;
}
if (watchdogKillTimer) {
  clearTimeout(watchdogKillTimer);
  watchdogKillTimer = null;
}
if (signalReceived) {
  // The signal handler owns cleanup and process exit code (130/143).
} else {
  const reasons = [];
  const lingerClosed = config.wsClients > 0 && lingerExpected ? Boolean(lingerClose?.closed) : null;
  if (completedResult) {
    reasons.push(...evaluateSoak({ ...completedResult, lingerClosed, lingerClose }, config).reasons);
    reasons.push(...fatalReasons);
  } else {
    reasons.push(...fatalReasons);
  }
  if (watchdogFired && !reasons.some((reason) => reason.includes("watchdog"))) {
    reasons.push(`soak watchdog timed out after ${config.durationMs + WATCHDOG_OVERHEAD_MS}ms`);
  }
  if (hubStop) {
    if (hubStop.timedOut) reasons.push(`throwaway hub did not exit within ${SHUTDOWN_TIMEOUT_MS}ms after SIGTERM; sent SIGKILL`);
    if (hubStop.postKillTimedOut) reasons.push(`throwaway hub did not exit within ${SIGKILL_WAIT_MS}ms after SIGKILL`);
    if (!hubStop.timedOut) {
      if (hubStop.error) reasons.push(`throwaway hub could not run: ${hubStop.error}`);
      else if (hubStop.code !== 0 || hubStop.signal !== null) {
        reasons.push(`throwaway hub did not exit cleanly after SIGTERM (code=${String(hubStop.code)}, signal=${String(hubStop.signal)})`);
      }
    }
  }
  for (const cleanupError of cleanupErrors) reasons.push(`cleanup: ${cleanupError}`);

  const hubLogs = hubHandle ? hubHandle.logs() : { stdout: "", stderr: "" };
  const gracefulExit = hubStop
    ? {
        code: hubStop.code ?? null,
        signal: hubStop.signal ?? null,
        timedOut: Boolean(hubStop.timedOut),
        forcedKill: Boolean(hubStop.forcedKill),
        ...(hubStop.postKillTimedOut ? { postKillTimedOut: true } : {}),
        ...(hubStop.error ? { error: hubStop.error } : {}),
      }
    : null;
  const diagnostics = {
    hubStdout: hubLogs.stdout,
    hubStderr: hubLogs.stderr,
    cleanupErrors,
    samplingErrorSamples,
  };
  const output = completedResult
    ? { ...completedResult, gracefulExit, lingerClosed, lingerClose, diagnostics, failures: reasons }
    : {
        durationSec: config.durationSec,
        elapsedMs: null,
        gracefulExit,
        lingerClosed,
        lingerClose,
        diagnostics,
        errorSamples,
        failures: reasons,
      };
  if (reasons.length) {
    if (hubLogs.stderr.trim()) console.error(`throwaway hub stderr:\n${hubLogs.stderr.trim()}`);
    if (hubLogs.stdout.trim()) console.error(`throwaway hub stdout:\n${hubLogs.stdout.trim()}`);
  }
  console.log(JSON.stringify(output, null, 2));
  process.exit(reasons.length ? 1 : 0);
}
