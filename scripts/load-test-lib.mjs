/** Pure configuration/statistics helpers for scripts/load-test.mjs (also unit-tested). */

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "ConfigError";
  }
}

const DEFAULTS = {
  LOAD_DURATION_SEC: 15,
  LOAD_CONCURRENCY: 4,
  LOAD_WS_CLIENTS: 2,
  LOAD_WS_PING_MS: 1000,
  LOAD_MAX_ERROR_RATE: 0.01,
  LOAD_MAX_P95_MS: 2000,
};

const LIMITS = {
  LOAD_DURATION_SEC: { min: 0, minExclusive: true, max: 86_400 },
  LOAD_CONCURRENCY: { integer: true, min: 1, max: 1000 },
  LOAD_WS_CLIENTS: { integer: true, min: 0, max: 1000 },
  LOAD_WS_PING_MS: { integer: true, min: 100, max: 3_600_000 },
  LOAD_MAX_ERROR_RATE: { min: 0, max: 1 },
  LOAD_MAX_P95_MS: { min: 0, max: 3_600_000 },
};

/** URL origin + path without credentials, query, hash or trailing slashes. */
export function redactUrl(value) {
  try {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, "");
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return "<invalid URL>";
  }
}

/** Parses and validates all environment variables up front; throws ConfigError with every problem. */
export function parseConfig(env = process.env) {
  const errors = [];
  const token = env.HUB_TOKEN;
  if (!token || !token.trim()) errors.push("HUB_TOKEN is required");

  const rawUrl = env.HUB_URL ?? "http://127.0.0.1:8787";
  let baseUrl = "";
  let target = "";
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") errors.push("HUB_URL must use http:// or https://");
    else if (!url.hostname) errors.push("HUB_URL must include a hostname");
    else {
      // Credentials, query strings and hashes are ignored for API requests and never printed.
      const path = url.pathname.replace(/\/+$/, "");
      baseUrl = `${url.protocol}//${url.host}${path}`;
      target = baseUrl;
    }
  } catch {
    errors.push("HUB_URL must be a valid URL");
  }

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
    const below = rule.minExclusive ? value <= rule.min : value < rule.min;
    if (below || (rule.max !== undefined && value > rule.max)) {
      const lower = rule.minExclusive ? `> ${rule.min}` : `>= ${rule.min}`;
      errors.push(`${name} must be ${lower}${rule.max !== undefined ? ` and <= ${rule.max}` : ""}`);
      continue;
    }
    numbers[name] = value;
  }

  if (errors.length) throw new ConfigError(errors.join("; "));
  const durationSec = numbers.LOAD_DURATION_SEC;
  return {
    token,
    baseUrl,
    target,
    durationSec,
    durationMs: Math.max(1, Math.ceil(durationSec * 1000)),
    concurrency: numbers.LOAD_CONCURRENCY,
    wsClients: numbers.LOAD_WS_CLIENTS,
    wsPingMs: numbers.LOAD_WS_PING_MS,
    maxErrorRate: numbers.LOAD_MAX_ERROR_RATE,
    maxP95Ms: numbers.LOAD_MAX_P95_MS,
  };
}

/** Nearest-rank percentile (p50 of two samples is the lower one), rounded to 0.1ms. */
export function percentile(values, p) {
  if (!values.length) return null;
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new RangeError("percentile must be between 0 and 100");
  const sorted = [...values].sort((a, b) => a - b);
  if (p === 0) return Math.round(sorted[0] * 10) / 10;
  const rank = Math.ceil((p / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return Math.round(sorted[index] * 10) / 10;
}

export function summarize(values) {
  return {
    count: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
    max: percentile(values, 100),
  };
}

/** Returns whether a measured result meets the configured gates, with explicit reasons. */
export function evaluateLoad(result, config) {
  const reasons = [];
  if (result.http.requests <= 0) reasons.push("no HTTP samples were collected");
  if (result.http.errorRate > config.maxErrorRate) reasons.push(`HTTP error rate ${result.http.errorRate} > ${config.maxErrorRate}`);
  if (config.maxP95Ms > 0 && result.http.latencyMs.p95 !== null && result.http.latencyMs.p95 > config.maxP95Ms)
    reasons.push(`HTTP p95 ${result.http.latencyMs.p95}ms > ${config.maxP95Ms}ms`);
  if (config.wsClients > 0) {
    if (result.ws.connected < config.wsClients) reasons.push(`only ${result.ws.connected}/${config.wsClients} WebSocket clients connected`);
    if (result.ws.answered < config.wsClients) reasons.push(`only ${result.ws.answered}/${config.wsClients} WebSocket clients answered pings`);
    if (result.ws.pingsSent <= 0 || result.ws.pongs <= 0) reasons.push("no WebSocket ping/pong samples were collected");
    if (result.ws.unexpectedCloses > 0) reasons.push(`${result.ws.unexpectedCloses} unexpected WebSocket close(s)`);
    if (result.ws.missedPings > 0) reasons.push(`${result.ws.missedPings} WebSocket ping(s) were not answered`);
    if (result.ws.errorRate > config.maxErrorRate) reasons.push(`WebSocket error rate ${result.ws.errorRate} > ${config.maxErrorRate}`);
  }
  return { failed: reasons.length > 0, reasons };
}
