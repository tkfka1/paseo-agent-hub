import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConfigError, evaluateLoad, parseConfig, percentile, redactUrl, summarize, type LoadConfig, type LoadResult } from "../scripts/load-test-lib.mjs";

const baseEnv = { HUB_TOKEN: "test-token" };

test("load-test config validates defaults and URL forms/redaction", () => {
  const defaults = parseConfig(baseEnv);
  assert.equal(defaults.baseUrl, "http://127.0.0.1:8787");
  assert.equal(defaults.target, "http://127.0.0.1:8787");
  assert.equal(defaults.durationSec, 15);
  assert.equal(defaults.durationMs, 15_000);
  assert.equal(defaults.concurrency, 4);
  assert.equal(defaults.wsClients, 2);
  assert.equal(defaults.wsPingMs, 1000);
  assert.equal(defaults.maxErrorRate, 0.01);
  assert.equal(defaults.maxP95Ms, 2000);

  const parsed = parseConfig({
    ...baseEnv,
    HUB_URL: "https://user:pass@example.test:9443/prefix///?token=query-secret#fragment",
    LOAD_DURATION_SEC: "2.5",
    LOAD_CONCURRENCY: "3",
    LOAD_WS_CLIENTS: "0",
    LOAD_WS_PING_MS: "250",
    LOAD_MAX_ERROR_RATE: "0",
    LOAD_MAX_P95_MS: "0",
  });
  assert.equal(parsed.baseUrl, "https://example.test:9443/prefix");
  assert.equal(parsed.target, "https://example.test:9443/prefix");
  assert.ok(!parsed.target.includes("user") && !parsed.target.includes("pass") && !parsed.target.includes("secret"));
  assert.equal(parsed.durationMs, 2500);
  assert.equal(parsed.concurrency, 3);
  assert.equal(parsed.wsClients, 0);
  assert.equal(parsed.maxP95Ms, 0);
  assert.equal(redactUrl("http://u:p@host/a?x=secret#f"), "http://host/a");
  assert.equal(redactUrl("not a url"), "<invalid URL>");
});

test("load-test config rejects missing token and non-finite/out-of-range values with ConfigError", () => {
  assert.throws(() => parseConfig({}), (error: unknown) => error instanceof ConfigError && /HUB_TOKEN/.test((error as Error).message));
  const invalid: Array<Record<string, string>> = [
    { HUB_URL: "ftp://example.test" },
    { HUB_URL: "not a url" },
    { LOAD_DURATION_SEC: "NaN" },
    { LOAD_DURATION_SEC: "abc" },
    { LOAD_DURATION_SEC: "0" },
    { LOAD_DURATION_SEC: "-1" },
    { LOAD_DURATION_SEC: "Infinity" },
    { LOAD_DURATION_SEC: "" },
    { LOAD_DURATION_SEC: "999999" },
    { LOAD_CONCURRENCY: "NaN" },
    { LOAD_CONCURRENCY: "0" },
    { LOAD_CONCURRENCY: "1.5" },
    { LOAD_CONCURRENCY: "1001" },
    { LOAD_WS_CLIENTS: "NaN" },
    { LOAD_WS_CLIENTS: "-1" },
    { LOAD_WS_CLIENTS: "1.5" },
    { LOAD_WS_PING_MS: "NaN" },
    { LOAD_WS_PING_MS: "1" },
    { LOAD_WS_PING_MS: "99" },
    { LOAD_MAX_ERROR_RATE: "NaN" },
    { LOAD_MAX_ERROR_RATE: "-0.1" },
    { LOAD_MAX_ERROR_RATE: "1.1" },
    { LOAD_MAX_P95_MS: "NaN" },
    { LOAD_MAX_P95_MS: "-1" },
  ];
  for (const env of invalid) {
    assert.throws(
      () => parseConfig({ ...baseEnv, ...env }),
      (error: unknown) => error instanceof ConfigError && Object.keys(env).some((name) => (error as Error).message.includes(name)),
      JSON.stringify(env),
    );
  }
});

test("load-test CLI exits 2 for missing token or invalid numeric env", () => {
  const script = fileURLToPath(new URL("../scripts/load-test.mjs", import.meta.url));
  const missing = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Invalid configuration: HUB_TOKEN is required/);
  const bad = spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, HUB_TOKEN: "t", LOAD_DURATION_SEC: "NaN" }, encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /LOAD_DURATION_SEC must be a finite number/);
});

test("percentile uses nearest rank instead of floor(p/100*n)", () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 50), 5);
  assert.equal(percentile([1, 2], 50), 1);
  assert.equal(percentile([1, 2], 95), 2);
  assert.equal(percentile([1, 2], 100), 2);
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 25), 1);
  assert.equal(percentile([1, 2, 3, 4], 75), 3);
  assert.equal(percentile([1, 2, 3, 4], 0), 1);
  assert.throws(() => percentile([1], -1), RangeError);
  assert.throws(() => percentile([1], 101), RangeError);
  assert.throws(() => percentile([1], Number.NaN), RangeError);
  const summary = summarize([1, 2, 3, 4]);
  assert.deepEqual(summary, { count: 4, p50: 2, p95: 4, p99: 4, max: 4 });
});

function config(overrides: Partial<LoadConfig> = {}): LoadConfig {
  return { ...parseConfig({ ...baseEnv, LOAD_WS_CLIENTS: "1" }), ...overrides };
}
type ResultOverrides = Partial<Omit<LoadResult, "http" | "ws">> & { http?: Partial<LoadResult["http"]>; ws?: Partial<LoadResult["ws"]> };
function result(overrides: ResultOverrides = {}): LoadResult {
  const base: LoadResult = {
    target: "http://127.0.0.1:8787",
    durationSec: 1,
    elapsedMs: 1000,
    http: { requests: 10, errors: 0, errorRate: 0, bytes: 100, latencyMs: summarize([1, 2, 3]) },
    ws: {
      clients: 1,
      connected: 1,
      answered: 1,
      messages: 2,
      errors: 0,
      attempts: 2,
      errorRate: 0,
      unexpectedCloses: 0,
      pingsSent: 1,
      pongs: 1,
      missedPings: 0,
      connectMs: summarize([5]),
      pingRttMs: summarize([1]),
    },
    thresholds: { maxErrorRate: 0.01, maxP95Ms: 2000 },
    errorSamples: [],
  };
  const { http: httpOverrides, ws: wsOverrides, ...rest } = overrides;
  return { ...base, ...rest, http: { ...base.http, ...httpOverrides }, ws: { ...base.ws, ...wsOverrides } };
}

test("evaluateLoad requires samples, client answers, thresholds and clean closes", () => {
  assert.deepEqual(evaluateLoad(result(), config()), { failed: false, reasons: [] });
  assert.equal(evaluateLoad(result({ http: { requests: 0, errorRate: 0, latencyMs: summarize([]) } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ http: { errorRate: 0.02 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ http: { latencyMs: summarize([3000]) } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { connected: 0 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { answered: 0 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { pingsSent: 0, pongs: 0 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { unexpectedCloses: 1 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { missedPings: 1 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { errorRate: 0.5, errors: 5 } }), config()).failed, true);
  assert.equal(evaluateLoad(result({ ws: { connected: 0, answered: 0, pingsSent: 0, pongs: 0 } }), config({ wsClients: 0 })).failed, false, "0 WS clients is HTTP-only");
});
