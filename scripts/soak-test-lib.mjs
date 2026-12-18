/** Pure configuration, metrics parsing and gate helpers for scripts/soak-test.mjs (also unit-tested). */

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

export class MetricsError extends Error {
  constructor(message) {
    super(message);
    this.name = "MetricsError";
  }
}

const DEFAULTS = {
  SOAK_DURATION_SEC: 60,
  SOAK_CONCURRENCY: 4,
  SOAK_WS_CLIENTS: 2,
  SOAK_MAX_HEAP_GROWTH_MB: 64,
  SOAK_MAX_RSS_GROWTH_MB: 128,
  SOAK_MAX_FD_GROWTH: 32,
};

const LIMITS = {
  // A minimum of one second keeps the sampler and WS ping loop able to collect samples.
  SOAK_DURATION_SEC: { min: 1, max: 86_400 },
  SOAK_CONCURRENCY: { integer: true, min: 1, max: 1000 },
  // 0 is supported as HTTP-only; an absent hub_ws_connections series is accepted only then.
  SOAK_WS_CLIENTS: { integer: true, min: 0, max: 1000 },
  SOAK_MAX_HEAP_GROWTH_MB: { min: 0, max: 1_000_000 },
  SOAK_MAX_RSS_GROWTH_MB: { min: 0, max: 1_000_000 },
  SOAK_MAX_FD_GROWTH: { integer: true, min: 0, max: 1_000_000 },
};

/** Parses and validates all soak environment variables up front; throws ConfigError with every problem. */
export function parseConfig(env = process.env) {
  const errors = [];
  const numbers = {};
  for (const [name, fallback] of Object.entries(DEFAULTS)) {
    const raw = env[name];
    if (raw === undefined) {
      numbers[name] = fallback;
      continue;
    }
    const value = Number(raw);
    const rule = LIMITS[name];
    if (String(raw).trim() === "" || !Number.isFinite(value)) {
      errors.push(`${name} must be a finite number`);
      continue;
    }
    if (rule.integer && !Number.isInteger(value)) {
      errors.push(`${name} must be an integer`);
      continue;
    }
    if (value < rule.min || value > rule.max) {
      errors.push(`${name} must be >= ${rule.min} and <= ${rule.max}`);
      continue;
    }
    numbers[name] = value;
  }
  if (errors.length) throw new ConfigError(errors.join("; "));
  const durationSec = numbers.SOAK_DURATION_SEC;
  return {
    durationSec,
    durationMs: Math.ceil(durationSec * 1000),
    concurrency: numbers.SOAK_CONCURRENCY,
    wsClients: numbers.SOAK_WS_CLIENTS,
    maxHeapGrowthMb: numbers.SOAK_MAX_HEAP_GROWTH_MB,
    maxRssGrowthMb: numbers.SOAK_MAX_RSS_GROWTH_MB,
    maxFdGrowth: numbers.SOAK_MAX_FD_GROWTH,
  };
}

/** HUB_* settings explicitly cleared (or blanked) for the throwaway child hub. */
export const CLEARED_HUB_ENV = Object.freeze([
  "HUB_DATABASE_URL",
  "HUB_ORACLE_CONNECT_STRING",
  "HUB_ORACLE_USER",
  "HUB_ORACLE_PASSWORD",
  "HUB_ORACLE_WALLET_DIR",
  "HUB_ORACLE_WALLET_PASSWORD",
  "HUB_ENCRYPTION_KEY",
  "HUB_BACKUP_DIR",
  "HUB_BACKUP_S3_BUCKET",
  "HUB_BACKUP_S3_ACCESS_KEY",
  "HUB_BACKUP_S3_SECRET_KEY",
  "HUB_BACKUP_S3_ENDPOINT",
  "HUB_BACKUP_S3_REGION",
  "HUB_BACKUP_S3_PREFIX",
  "HUB_PUBLIC_URL",
  "HUB_TRUST_PROXY",
]);

/**
 * Builds the throwaway hub's environment: every inherited HUB_* variable is removed, and all
 * database/Oracle/encryption/backup/S3 settings are explicitly blanked before setting test values.
 * Other inherited variables (PATH, TMPDIR, locale, ...) are kept for the Node process.
 */
export function buildChildEnv({ env = process.env, port, dataDir, webDir, token } = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new RangeError("port must be an integer between 1 and 65535");
  if (!dataDir || !webDir || !token) throw new TypeError("dataDir, webDir and token are required");
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.toUpperCase().startsWith("HUB_")) continue;
    out[key] = value;
  }
  for (const name of CLEARED_HUB_ENV) out[name] = "";
  out.HUB_HOST = "127.0.0.1";
  out.HUB_PORT = String(port);
  out.HUB_TOKEN = token;
  out.HUB_DATA_DIR = dataDir;
  out.HUB_WEB_DIR = webDir;
  out.LOG_LEVEL = "error";
  return out;
}

const TARGET_METRICS = {
  rss: "hub_process_memory_rss_bytes",
  heap: "hub_process_memory_heap_used_bytes",
  ws: "hub_ws_connections",
};
const TARGET_NAMES = new Set(Object.values(TARGET_METRICS));
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseSampleLine(line) {
  const nameMatch = METRIC_NAME.exec(line);
  if (!nameMatch) throw new MetricsError(`malformed metric line: ${line}`);
  const name = nameMatch[0];
  let i = name.length;
  let labels = "";
  if (line[i] === "{") {
    const start = i + 1;
    let inQuotes = false;
    let escaped = false;
    let closed = false;
    for (i = start; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inQuotes && ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = !inQuotes;
        continue;
      }
      if (!inQuotes && ch === "}") {
        closed = true;
        break;
      }
    }
    if (!closed) throw new MetricsError(`unterminated metric labels: ${line}`);
    labels = line.slice(start, i);
    i++;
  }
  if (i < line.length && !/\s/.test(line[i])) throw new MetricsError(`malformed metric line: ${line}`);
  const rest = line.slice(i).trim();
  if (!rest) throw new MetricsError(`metric line has no value: ${line}`);
  const parts = rest.split(/\s+/);
  if (parts.length !== 1) throw new MetricsError(`unexpected trailing tokens on metric line: ${line}`);
  const valueText = parts[0];
  if (!NUMBER.test(valueText)) throw new MetricsError(`invalid metric value for ${name}: ${valueText}`);
  const value = Number(valueText);
  if (!Number.isFinite(value)) throw new MetricsError(`non-finite metric value for ${name}: ${valueText}`);
  return { name, labels, value };
}

/**
 * Strictly parses hub_process_memory_{rss,heap}_used_bytes and hub_ws_connections from Prometheus
 * text. Requires finite values, gauge TYPE metadata and no labels/duplicates on those series.
 * An absent hub_ws_connections sample is accepted (as 0) only when allowAbsentWs is set for a
 * zero-client HTTP-only soak; otherwise it is an error.
 */
export function parseMetrics(text, { allowAbsentWs = false } = {}) {
  if (typeof text !== "string") throw new MetricsError("metrics response must be text");
  const types = new Map();
  const samples = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      const typeMatch = /^#\s+TYPE\s+(\S+)\s+(\S+)\s*$/.exec(line);
      if (typeMatch) {
        const [, name, type] = typeMatch;
        const previous = types.get(name);
        if (previous !== undefined && previous !== type) throw new MetricsError(`conflicting TYPE for ${name}: ${previous} vs ${type}`);
        types.set(name, type);
      }
      continue;
    }
    const sample = parseSampleLine(line);
    if (!TARGET_NAMES.has(sample.name)) continue;
    if (sample.labels.trim() !== "") throw new MetricsError(`${sample.name} must not have labels`);
    if (samples.has(sample.name)) throw new MetricsError(`duplicate sample for ${sample.name}`);
    if (sample.name === TARGET_METRICS.ws && (!Number.isInteger(sample.value) || sample.value < 0)) {
      throw new MetricsError(`${sample.name} must be a non-negative integer`);
    }
    if (sample.name !== TARGET_METRICS.ws && sample.value < 0) throw new MetricsError(`${sample.name} must be non-negative`);
    samples.set(sample.name, sample.value);
  }
  for (const name of TARGET_NAMES) {
    if (types.get(name) !== "gauge") throw new MetricsError(`${name} must have TYPE gauge`);
  }
  const rss = samples.get(TARGET_METRICS.rss);
  const heap = samples.get(TARGET_METRICS.heap);
  if (rss === undefined) throw new MetricsError(`${TARGET_METRICS.rss} metric is missing`);
  if (heap === undefined) throw new MetricsError(`${TARGET_METRICS.heap} metric is missing`);
  let ws = samples.get(TARGET_METRICS.ws);
  if (ws === undefined) {
    if (!allowAbsentWs) throw new MetricsError(`${TARGET_METRICS.ws} metric is absent while WebSocket clients are enabled`);
    ws = 0;
  }
  return { rss, heap, ws };
}

/**
 * Watches one WebSocket held open across graceful shutdown. Handles errors continuously (never
 * leaving an unhandled error after open), settles the open promise once, records close code/reason
 * and timing, and makes timeout cleanup removable/terminable without throwing.
 */
export function watchLingerSocket(ws, { timeoutMs, now = () => Date.now() } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a positive finite number");
  const errorText = (error) => {
    try {
      return error instanceof Error ? error.message : typeof error === "string" ? error : String(error);
    } catch {
      return "unprintable error";
    }
  };
  let openedAt = null;
  let closeInfo = null;
  let socketError = null;
  let terminateError = null;
  let openSettled = false;
  let aborting = false;
  let openTimer = null;
  let resolveOpen;
  let rejectOpen;
  let resolveClosed;
  const opened = new Promise((resolve, reject) => {
    resolveOpen = resolve;
    rejectOpen = reject;
  });
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const removeListener = typeof ws.removeListener === "function" ? ws.removeListener.bind(ws) : typeof ws.off === "function" ? ws.off.bind(ws) : null;
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    if (openTimer) clearTimeout(openTimer);
    openTimer = null;
    if (removeListener) {
      removeListener("open", onOpen);
      removeListener("error", onError);
      removeListener("close", onClose);
    }
  };
  function terminate() {
    try {
      ws.terminate();
      return true;
    } catch (error) {
      terminateError = terminateError ?? errorText(error);
      return false;
    }
  }
  function onOpen() {
    if (openSettled) return;
    openSettled = true;
    if (openTimer) clearTimeout(openTimer);
    openTimer = null;
    openedAt = now();
    resolveOpen({ openedAt });
  }
  function settleBeforeOpen(error) {
    // ws queues the abort error/close on process.nextTick for a CONNECTING socket. Our next tick
    // runs after it, so the listeners stay installed through the intentional abort event; then
    // clean up and reject the open promise.
    process.nextTick(() => {
      detach();
      rejectOpen(error);
    });
  }
  function onError(error) {
    const text = errorText(error);
    if (!openSettled) {
      openSettled = true;
      aborting = true;
      if (openTimer) clearTimeout(openTimer);
      openTimer = null;
      terminate();
      settleBeforeOpen(new Error(`linger WebSocket error before open: ${text}`));
      return;
    }
    if (aborting && !closeInfo) return;
    if (!closeInfo) socketError = socketError ?? text;
  }
  function onClose(code, reason) {
    const at = now();
    if (!closeInfo) {
      const numericCode = Number.isInteger(code) ? code : null;
      let reasonText = "";
      try {
        reasonText = reason == null ? "" : String(reason);
      } catch {
        reasonText = "unprintable reason";
      }
      closeInfo = {
        at,
        code: numericCode,
        reason: reasonText.slice(0, 200),
        clean: numericCode === 1000 || numericCode === 1001,
        afterOpen: openedAt !== null,
        ...(openedAt !== null ? { afterOpenMs: at - openedAt } : {}),
      };
    }
    if (!openSettled) {
      openSettled = true;
      if (openTimer) clearTimeout(openTimer);
      openTimer = null;
      rejectOpen(new Error(`linger WebSocket closed before open (code=${String(code)})`));
    }
    resolveClosed(closeInfo);
  }
  ws.on("open", onOpen);
  ws.on("error", onError);
  ws.on("close", onClose);
  openTimer = setTimeout(() => {
    openTimer = null;
    if (openSettled) return;
    openSettled = true;
    aborting = true;
    terminate();
    settleBeforeOpen(new Error(`linger WebSocket did not open within ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    opened,
    waitClosed(waitMs) {
      if (!Number.isFinite(waitMs) || waitMs < 0) return Promise.reject(new RangeError("waitMs must be a non-negative finite number"));
      if (closeInfo) return Promise.resolve(closeInfo);
      let timer = null;
      return Promise.race([
        closed,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), waitMs);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    },
    terminate,
    detach,
    get openedAt() {
      return openedAt;
    },
    get closeInfo() {
      return closeInfo;
    },
    get error() {
      return socketError;
    },
    get terminateError() {
      return terminateError;
    },
    get detached() {
      return detached;
    },
  };
}
/** Allows a small scheduling/timer jitter at the duration boundary without hiding real shortfalls. */
const ELAPSED_TOLERANCE_MS = 50;

/** Returns whether a measured soak result meets the configured gates, with explicit reasons. */
export function evaluateSoak(result, config) {
  const reasons = [];
  const traffic = result.traffic;
  if (!Number.isFinite(result.elapsedMs) || result.elapsedMs < config.durationMs - ELAPSED_TOLERANCE_MS) {
    reasons.push(`measured soak elapsed ${String(result.elapsedMs)}ms is shorter than scheduled ${config.durationMs}ms`);
  }
  if (!Number.isFinite(traffic.httpRequests) || traffic.httpRequests <= 0) reasons.push("no HTTP requests were collected");
  if (!Number.isFinite(traffic.httpErrors) || traffic.httpErrors < 0) reasons.push("HTTP error count is not a valid non-negative number");
  else if (traffic.httpErrors !== 0) reasons.push(`${traffic.httpErrors} HTTP request error(s)`);
  const wsCounters = {
    wsConnected: traffic.wsConnected,
    wsAnswered: traffic.wsAnswered,
    wsPings: traffic.wsPings,
    wsPongs: traffic.wsPongs,
    wsMissedPings: traffic.wsMissedPings,
    wsErrors: traffic.wsErrors,
    wsUnexpectedCloses: traffic.wsUnexpectedCloses,
    wsConnectTimeouts: traffic.wsConnectTimeouts,
    wsCloseTimeouts: traffic.wsCloseTimeouts,
  };
  for (const [name, value] of Object.entries(wsCounters)) {
    if (!Number.isFinite(value) || value < 0) reasons.push(`${name} is not a valid non-negative number`);
  }
  if (!Number.isFinite(result.sampling.errors) || result.sampling.errors < 0) reasons.push("metrics sample error count is not valid");
  if (!Number.isFinite(result.sampling.count) || result.sampling.count < 0) reasons.push("metrics sample count is not valid");

  if (!Number.isFinite(result.memory.heapGrowthMb)) reasons.push("heap growth is not a finite measurement");
  else if (result.memory.heapGrowthMb > config.maxHeapGrowthMb)
    reasons.push(`heap growth ${result.memory.heapGrowthMb.toFixed(1)}MB > ${config.maxHeapGrowthMb}MB`);
  if (!Number.isFinite(result.memory.rssGrowthMb)) reasons.push("RSS growth is not a finite measurement");
  else if (result.memory.rssGrowthMb > config.maxRssGrowthMb)
    reasons.push(`RSS growth ${result.memory.rssGrowthMb.toFixed(1)}MB > ${config.maxRssGrowthMb}MB`);
  if (!Number.isFinite(result.fdGrowth)) reasons.push("FD growth is not a finite measurement");
  else if (result.fdGrowth > config.maxFdGrowth) reasons.push(`FD growth ${result.fdGrowth} > ${config.maxFdGrowth}`);

  if (!Number.isFinite(result.wsOpenAfterClose) || result.wsOpenAfterClose < 0) {
    reasons.push(`hub_ws_connections after close is not a valid count: ${String(result.wsOpenAfterClose)}`);
  } else if (result.wsOpenAfterClose !== 0) {
    reasons.push(`hub_ws_connections is ${result.wsOpenAfterClose} after closing clients, expected 0`);
  }

  if (traffic.wsErrors > 0) reasons.push(`${traffic.wsErrors} WebSocket error(s)`);
  if (traffic.wsUnexpectedCloses > 0) reasons.push(`${traffic.wsUnexpectedCloses} unexpected WebSocket close(s)`);
  if (config.wsClients > 0) {
    if (traffic.wsConnected < config.wsClients) reasons.push(`only ${traffic.wsConnected}/${config.wsClients} WebSocket clients connected`);
    if (traffic.wsAnswered < config.wsClients) reasons.push(`only ${traffic.wsAnswered}/${config.wsClients} WebSocket clients answered pings`);
    if (!(traffic.wsPings > 0) || !(traffic.wsPongs > 0)) reasons.push("no WebSocket ping/pong samples were collected");
    if (traffic.wsMissedPings > 0) reasons.push(`${traffic.wsMissedPings} WebSocket ping(s) were not answered`);
    if (traffic.wsConnectTimeouts > 0) reasons.push(`${traffic.wsConnectTimeouts} WebSocket connection timeout(s)`);
    if (traffic.wsCloseTimeouts > 0) reasons.push(`${traffic.wsCloseTimeouts} WebSocket close timeout(s)`);
    if (result.lingerClosed !== true) reasons.push("linger WebSocket was not closed by graceful shutdown");
    if (result.lingerClose) {
      if (result.lingerClose.closed !== true) reasons.push("linger WebSocket close details report it was not closed");
      if (result.lingerClose.error) reasons.push(`linger WebSocket reported error: ${result.lingerClose.error}`);
      if (result.lingerClose.terminateError) reasons.push(`linger WebSocket terminate failed: ${result.lingerClose.terminateError}`);
    }
  } else if (result.lingerClosed !== null && result.lingerClosed !== undefined) {
    reasons.push("linger WebSocket check must be skipped during HTTP-only soak (SOAK_WS_CLIENTS=0)");
  }
  if (result.sampling.errors > 0) reasons.push(`${result.sampling.errors} metrics sample request(s) failed`);
  if (result.sampling.count <= 0) reasons.push("no metrics samples were collected during the soak");
  return { failed: reasons.length > 0, reasons };
}
