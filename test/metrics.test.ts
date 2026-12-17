import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { SESSION_COOKIE, TokenAuth } from "../server/auth.ts";
import { Counter, Gauge, Histogram, metrics, renderMetrics, resetMetrics } from "../server/metrics.ts";
import { forgetHostMetrics, reconcileHostMetrics, trackHostMetrics } from "../server/hostMetrics.ts";
import { registerApiAuth } from "../server/http.ts";
import { metricsRoutes } from "../server/routes/metrics.ts";
import { memoryStorage } from "./helpers.ts";

function parseSample(line: string) {
  const match = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})? (\S+)$/);
  assert.ok(match, `valid sample line: ${line}`);
  const labels: Record<string, string> = {};
  if (match[2] !== undefined) {
    const raw = match[2];
    let i = 0;
    while (i < raw.length) {
      const nameMatch = raw.slice(i).match(/^([a-zA-Z_][a-zA-Z0-9_]*)=/);
      assert.ok(nameMatch, `label name in ${line}`);
      const name = nameMatch[1];
      i += nameMatch[0].length;
      assert.equal(raw[i], '"', `quoted value in ${line}`);
      i++;
      let value = "";
      let closed = false;
      while (i < raw.length) {
        const ch = raw[i++];
        if (ch === '"') {
          closed = true;
          break;
        }
        if (ch === "\\") {
          const escaped = raw[i++];
          if (escaped === "\\") value += "\\";
          else if (escaped === '"') value += '"';
          else if (escaped === "n") value += "\n";
          else assert.fail(`invalid Prometheus escape \\${escaped} in ${line}`);
        } else {
          assert.ok(ch >= " " && ch !== "\u007f", `no raw control char in ${line}`);
          value += ch;
        }
      }
      assert.ok(closed, `closed label value in ${line}`);
      labels[name] = value;
      if (raw[i] === ",") {
        i++;
        assert.ok(i < raw.length, `no trailing comma in ${line}`);
      }
    }
  }
  const value = Number(match[3]);
  assert.ok(Number.isFinite(value), `finite numeric value in ${line}`);
  return { name: match[1], labels, value };
}

function parseExposition(text: string) {
  const lines = text.split("\n");
  assert.equal(lines.pop(), "", "trailing newline");
  const samples: Array<{ name: string; labels: Record<string, string>; value: number }> = [];
  for (const line of lines) {
    if (line.startsWith("#")) continue;
    assert.ok(line.length > 0, "no blank exposition line");
    samples.push(parseSample(line));
  }
  return samples;
}

test("metric primitives render Prometheus text with escaped labels and copied label inputs", () => {
  const counter = new Counter();
  counter.inc({ method: "GET", route: '/x"y\\z\n', status: "200" });
  counter.inc({ status: "200", route: '/x"y\\z\n', method: "GET" }, 2);
  const text = counter.render("test_total", "help").join("\n");
  assert.ok(text.includes('test_total{method="GET",route="/x\\"y\\\\z\\n",status="200"} 3'), text);

  const gauge = new Gauge();
  gauge.set(2, { host: "h1" });
  gauge.inc({ host: "h1" });
  gauge.dec({ host: "h1" }, 3);
  assert.equal(gauge.get({ host: "h1" }), 0);
  assert.match(gauge.render("g", "help").join("\n"), /^g\{host="h1"\} 0$/m);

  const histogram = new Histogram([0.1, 1]);
  histogram.observe(0.05, { route: "/a" });
  histogram.observe(2, { route: "/a" });
  const h = histogram.render("d", "help").join("\n");
  assert.match(h, /d_bucket\{le="0.1",route="\/a"\} 1/);
  assert.match(h, /d_bucket\{le="1",route="\/a"\} 1/);
  assert.match(h, /d_bucket\{le="\+Inf",route="\/a"\} 2/);
  assert.match(h, /d_count\{route="\/a"\} 2/);
  assert.match(h, /d_sum\{route="\/a"\} 2.05/);

  // Stored labels are copied: mutating the caller's object does not rewrite the series.
  const labels = { route: "/before", method: "GET" };
  const copied = new Counter();
  copied.inc(labels);
  labels.route = "/after";
  assert.equal(copied.get({ route: "/before", method: "GET" }), 1);
  assert.equal(copied.get({ route: "/after", method: "GET" }), 0);
  assert.match(copied.render("c", "help").join("\n"), /route="\/before"/);

  // Empty label values stay distinct from the unlabeled series.
  const empty = new Counter();
  empty.inc({});
  empty.inc({ flag: "" });
  assert.equal(empty.get({}), 1);
  assert.equal(empty.get({ flag: "" }), 1);
  const emptyText = empty.render("e", "help").join("\n");
  assert.match(emptyText, /^e 1$/m);
  assert.match(emptyText, /^e\{flag=""\} 1$/m);

  // CR/control characters cannot smuggle raw lines or controls into exposition output.
  const control = new Counter();
  control.inc({ route: "a\rb\u0000c" });
  const controlText = control.render("x", "help").join("\n");
  assert.ok(!/[\r\u0000]/.test(controlText), "no raw control characters");
  assert.ok(controlText.includes('route="a\\nb c"'), controlText);
});

test("metric primitives validate bounds/values and support series removal", () => {
  const counter = new Counter();
  counter.inc({ result: "ok" });
  counter.inc({ result: "bad" });
  counter.remove({ result: "bad" });
  assert.equal(counter.get({ result: "bad" }), 0);
  assert.ok(!counter.render("c", "help").join("\n").includes('result="bad"'));
  assert.match(counter.render("c", "help").join("\n"), /c\{result="ok"\} 1/);

  const gauge = new Gauge();
  gauge.set(1, { host: "h1" });
  gauge.remove({ host: "h1" });
  assert.equal(gauge.get({ host: "h1" }), 0);
  assert.ok(!gauge.render("g", "help").join("\n").includes('host="h1"'));

  const histogram = new Histogram([0.1, 1]);
  histogram.observe(0.05);
  histogram.remove();
  assert.deepEqual(histogram.render("h", "help"), ["# HELP h help", "# TYPE h histogram"]);

  const bounds = [0.1, 1];
  const copiedBounds = new Histogram(bounds);
  bounds[0] = 99;
  bounds.push(100);
  copiedBounds.observe(0.05);
  const rendered = copiedBounds.render("b", "help").join("\n");
  assert.match(rendered, /b_bucket\{le="0\.1"\} 1/);
  assert.doesNotMatch(rendered, /le="99"|le="100"/);
  assert.throws(() => new Histogram([1, 1]), RangeError, "duplicate bounds");
  assert.throws(() => new Histogram([2, 1]), RangeError, "descending bounds");
  assert.throws(() => new Histogram([Number.NaN]), RangeError, "NaN bound");
  assert.throws(() => new Histogram([Number.POSITIVE_INFINITY]), RangeError, "infinite bound");

  assert.throws(() => counter.inc({}, -1), RangeError, "negative counter increment");
  assert.throws(() => counter.inc({}, Number.NaN), RangeError, "NaN counter increment");
  assert.throws(() => counter.inc({}, Number.POSITIVE_INFINITY), RangeError, "infinite counter increment");
  assert.throws(() => gauge.set(Number.NaN), RangeError, "NaN gauge value");
  assert.throws(() => gauge.inc({}, -1), RangeError, "negative gauge increment");
  assert.doesNotThrow(() => gauge.set(-2, { host: "negative" }));
  assert.throws(() => histogram.observe(Number.NaN), RangeError, "NaN observation");
  assert.throws(() => histogram.observe(Number.POSITIVE_INFINITY), RangeError, "infinite observation");
});

test("renderMetrics produces Prometheus-parseable exposition and includes registered series and process gauges", () => {
  resetMetrics();
  try {
    metrics.httpRequests.inc({ method: "GET", route: '/api/state\r"\\', status: "200" });
    metrics.wsConnections.inc();
    metrics.hostOnline.set(1, { host: "h1" });
    metrics.hostDrops.inc({ host: "h1" }, 2);
    metrics.uploads.inc({ result: "ok" });
    const text = renderMetrics();
    const parsed = parseExposition(text);
    const samples = new Map(parsed.map((sample) => [`${sample.name}|${JSON.stringify(sample.labels)}`, sample.value]));
    assert.equal(samples.get(`${"hub_http_requests_total"}|${JSON.stringify({ method: "GET", route: '/api/state\n"\\', status: "200" })}`), 1);
    assert.equal(samples.get("hub_ws_connections|{}"), 1);
    assert.equal(samples.get("hub_host_online|" + JSON.stringify({ host: "h1" })), 1);
    assert.equal(samples.get("hub_host_drops_total|" + JSON.stringify({ host: "h1" })), 2);
    assert.equal(samples.get("hub_uploads_total|" + JSON.stringify({ result: "ok" })), 1);
    assert.ok([...samples.keys()].some((key) => key.startsWith("hub_process_uptime_seconds|")));
    assert.ok([...samples.keys()].some((key) => key.startsWith("hub_process_memory_rss_bytes|")));
  } finally {
    resetMetrics();
  }
});

test("host metric series track drops, disappear on removal, and reconcile with the current host list", () => {
  resetMetrics();
  try {
    trackHostMetrics({ id: "h1", status: "connecting", health: { drops: 0 } });
    assert.equal(metrics.hostOnline.get({ host: "h1" }), 0);
    trackHostMetrics({ id: "h1", status: "online", health: { drops: 0 } });
    assert.equal(metrics.hostOnline.get({ host: "h1" }), 1);
    assert.equal(metrics.hostDrops.get({ host: "h1" }), 0);
    trackHostMetrics({ id: "h1", status: "online", health: { drops: 2 } });
    assert.equal(metrics.hostDrops.get({ host: "h1" }), 2);
    trackHostMetrics({ id: "h1", status: "online", health: { drops: 2 } });
    assert.equal(metrics.hostDrops.get({ host: "h1" }), 2, "unchanged drop count is not double counted");

    // Recreated connection (e.g. restore) resets the cumulative counter instead of keeping or adding to the old value.
    trackHostMetrics({ id: "h1", status: "online", health: { drops: 1 } });
    assert.equal(metrics.hostDrops.get({ host: "h1" }), 1);

    forgetHostMetrics("h1");
    assert.equal(metrics.hostOnline.get({ host: "h1" }), 0);
    assert.equal(metrics.hostDrops.get({ host: "h1" }), 0);
    const afterForget = `${metrics.hostOnline.render("o", "h").join("\n")}\n${metrics.hostDrops.render("d", "h").join("\n")}`;
    assert.doesNotMatch(afterForget, /host="h1"/, "removed host leaves no series");

    reconcileHostMetrics([
      { id: "old", status: "online", health: { drops: 3 } },
      { id: "new", status: "connecting", health: { drops: 0 } },
    ]);
    assert.equal(metrics.hostOnline.get({ host: "old" }), 1);
    assert.equal(metrics.hostDrops.get({ host: "old" }), 3);
    assert.equal(metrics.hostOnline.get({ host: "new" }), 0);

    reconcileHostMetrics([{ id: "new", status: "online", health: { drops: 0 } }]);
    assert.equal(metrics.hostOnline.get({ host: "new" }), 1);
    const reconciled = `${metrics.hostOnline.render("o", "h").join("\n")}\n${metrics.hostDrops.render("d", "h").join("\n")}`;
    assert.doesNotMatch(reconciled, /host="old"/, "hosts no longer present are pruned");
    assert.match(reconciled, /o\{host="new"\} 1/);
    assert.doesNotMatch(reconciled, /d\{host="old"\}/);

    trackHostMetrics({ id: "disabled", status: "disabled", health: { drops: 0 } });
    assert.doesNotMatch(metrics.hostOnline.render("o", "h").join("\n"), /host="disabled"/, "disabled hosts are not exported as offline");
    trackHostMetrics({ id: "disabled", status: "connecting", health: { drops: 0 } });
    assert.equal(metrics.hostOnline.get({ host: "disabled" }), 0, "re-enabled host reports non-online status again");

    reconcileHostMetrics([]);
    assert.doesNotMatch(metrics.hostOnline.render("o", "h").join("\n"), /host="new"/);
  } finally {
    reconcileHostMetrics([]);
    resetMetrics();
  }
});

test("/api/metrics requires auth, accepts Bearer or session cookie, and serves text/plain without caching", async () => {
  resetMetrics();
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    registerApiAuth(app, auth);
    await metricsRoutes(app);
    metrics.uploads.inc({ result: "ok" }, 4);

    const anonymous = await app.inject({ method: "GET", url: "/api/metrics" });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(anonymous.json().code, "unauthorized");

    const bearer = await app.inject({ method: "GET", url: "/api/metrics", headers: { authorization: `Bearer ${"t".repeat(24)}` } });
    assert.equal(bearer.statusCode, 200);
    assert.match(String(bearer.headers["content-type"] ?? ""), /^text\/plain; version=0\.0\.4/);
    assert.equal(bearer.headers["cache-control"], "no-store");
    assert.match(bearer.body, /hub_uploads_total\{result="ok"\} 4/);

    const cookieValue = auth.issueSession().value;
    const cookie = await app.inject({
      method: "GET",
      url: "/api/metrics",
      headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(cookieValue)}` },
    });
    assert.equal(cookie.statusCode, 200);
    assert.match(cookie.body, /hub_uploads_total\{result="ok"\} 4/);
  } finally {
    await app.close();
    resetMetrics();
  }
});
