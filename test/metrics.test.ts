import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { Counter, Gauge, Histogram, metrics, renderMetrics, resetMetrics } from "../server/metrics.ts";
import { metricsRoutes } from "../server/routes/metrics.ts";

test("metric primitives render Prometheus text with escaped labels", () => {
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
});

test("renderMetrics includes registered series and process gauges", () => {
  resetMetrics();
  metrics.httpRequests.inc({ method: "GET", route: "/api/state", status: "200" });
  metrics.wsConnections.inc();
  metrics.hostOnline.set(1, { host: "h1" });
  metrics.uploads.inc({ result: "ok" });
  const text = renderMetrics();
  assert.match(text, /hub_http_requests_total\{method="GET",route="\/api\/state",status="200"\} 1/);
  assert.match(text, /hub_ws_connections 1/);
  assert.match(text, /hub_host_online\{host="h1"\} 1/);
  assert.match(text, /hub_uploads_total\{result="ok"\} 1/);
  assert.match(text, /hub_process_uptime_seconds \d+/);
  assert.match(text, /hub_process_memory_rss_bytes \d+/);
  resetMetrics();
});

test("/api/metrics serves text/plain without caching", async () => {
  resetMetrics();
  metrics.uploads.inc({ result: "ok" }, 4);
  const app = Fastify();
  await metricsRoutes(app);
  const res = await app.inject({ method: "GET", url: "/api/metrics" });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["content-type"], /^text\/plain; version=0\.0\.4/);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.match(res.body, /hub_uploads_total\{result="ok"\} 4/);
  await app.close();
});
