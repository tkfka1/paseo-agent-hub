/**
 * Nightly/local soak probe: starts a throwaway hub from dist-server, runs HTTP + WebSocket
 * traffic, and checks for memory, file-descriptor and WebSocket leaks. Also checks graceful SIGTERM.
 *
 *   npm run build && npm run test:soak
 *
 * Environment:
 *   SOAK_DURATION_SEC (default 60), SOAK_CONCURRENCY (default 4), SOAK_WS_CLIENTS (default 2),
 *   SOAK_MAX_HEAP_GROWTH_MB (default 64), SOAK_MAX_RSS_GROWTH_MB (default 128),
 *   SOAK_MAX_FD_GROWTH (default 32).
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "node:net";
import { WebSocket } from "ws";

const root = resolve(new URL("..", import.meta.url).pathname);
const durationMs = Number(process.env.SOAK_DURATION_SEC ?? 60) * 1000;
const concurrency = Math.max(1, Number(process.env.SOAK_CONCURRENCY ?? 4));
const wsClients = Math.max(0, Number(process.env.SOAK_WS_CLIENTS ?? 2));
const maxHeapGrowthMb = Number(process.env.SOAK_MAX_HEAP_GROWTH_MB ?? 64);
const maxRssGrowthMb = Number(process.env.SOAK_MAX_RSS_GROWTH_MB ?? 128);
const maxFdGrowth = Number(process.env.SOAK_MAX_FD_GROWTH ?? 32);
const token = "soak-token-0123456789-abcdef";
const tmp = mkdtempSync(join(tmpdir(), "hub-soak-"));

const freePort = () =>
  new Promise((res) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => res(port));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const auth = { authorization: `Bearer ${token}` };
const hub = spawn(process.execPath, ["dist-server/server/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    HUB_HOST: "127.0.0.1",
    HUB_PORT: String(port),
    HUB_TOKEN: token,
    HUB_DATA_DIR: join(tmp, "data"),
    HUB_WEB_DIR: join(root, "dist-web"),
    HUB_DATABASE_URL: "",
    LOG_LEVEL: "error",
  },
  stdio: ["ignore", "ignore", "inherit"],
});

const parseMetrics = (text) => {
  const num = (name) => Number(text.match(new RegExp(`^${name} ([0-9.eE+-]+)$`, "m"))?.[1] ?? NaN);
  return { rss: num("hub_process_memory_rss_bytes"), heap: num("hub_process_memory_heap_used_bytes"), ws: num("hub_ws_connections") };
};
const readMetrics = async () => parseMetrics(await (await fetch(base + "/api/metrics", { headers: auth })).text());
const fdCount = () => {
  try {
    return readdirSync(`/proc/${hub.pid}/fd`).length;
  } catch {
    return null;
  }
};

let linger = null;
let lingerClosed = false;
let exitInfo = null;
let failed = false;
try {
  let ready = false;
  for (let i = 0; i < 80; i++) {
    if (await fetch(base + "/readyz").then((r) => r.ok, () => false)) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (!ready) throw new Error("throwaway hub did not become ready");

  // Warm up one pass before taking the baseline.
  await fetch(base + "/api/state", { headers: auth }).then((r) => r.text());
  await sleep(200);
  const before = await readMetrics();
  const fdsBefore = fdCount();
  const samples = [];
  const deadline = Date.now() + durationMs;
  let httpRequests = 0;
  let httpErrors = 0;
  let wsPings = 0;
  let wsPongs = 0;
  let wsErrors = 0;
  let stop = false;

  const workers = Array.from({ length: concurrency }, async () => {
    while (!stop && Date.now() < deadline) {
      try {
        const res = await fetch(base + "/api/state", { headers: auth, signal: AbortSignal.timeout(5000) });
        await res.arrayBuffer();
        httpRequests++;
        if (!res.ok) httpErrors++;
      } catch {
        httpErrors++;
      }
      await sleep(20);
    }
  });
  const closes = [];
  const sockets = [];
  for (let i = 0; i < wsClients; i++) {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/api/ws`, { headers: auth });
    sockets.push(ws);
    ws.on("open", () => {
      const timer = setInterval(() => {
        if (stop) return;
        try {
          ws.send(JSON.stringify({ t: "ping" }));
          wsPings++;
        } catch {
          wsErrors++;
        }
      }, 500);
      ws.on("close", () => clearInterval(timer));
    });
    ws.on("message", (raw) => {
      try {
        if (JSON.parse(String(raw)).t === "pong") wsPongs++;
      } catch {
        wsErrors++;
      }
    });
    ws.on("error", () => wsErrors++);
    closes.push(new Promise((res) => ws.on("close", res)));
  }
  const sampler = setInterval(async () => {
    try {
      const sample = await readMetrics();
      samples.push({ heapMb: Math.round((sample.heap / 1_048_576) * 10) / 10, rssMb: Math.round((sample.rss / 1_048_576) * 10) / 10, ws: sample.ws });
    } catch {
      /* sampling must not affect the result */
    }
  }, Math.max(500, Math.min(5000, durationMs / 4)));
  await Promise.all(workers);
  stop = true;
  clearInterval(sampler);
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  await Promise.race([Promise.all(closes), sleep(2000)]);
  await sleep(500);
  const after = await readMetrics();
  const fdsAfter = fdCount();
  // Keep one WebSocket open through SIGTERM: graceful shutdown must close connections and still exit 0.
  linger = new WebSocket(`${base.replace(/^http/, "ws")}/api/ws`, { headers: auth });
  linger.on("close", () => (lingerClosed = true));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("linger WebSocket did not open")), 2000);
    linger.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    linger.once("error", reject);
  });
  const heapGrowthMb = (after.heap - before.heap) / 1_048_576;
  const rssGrowthMb = (after.rss - before.rss) / 1_048_576;
  const fdGrowth = fdsBefore === null || fdsAfter === null ? null : fdsAfter - fdsBefore;
  const result = {
    durationSec: durationMs / 1000,
    traffic: { httpRequests, httpErrors, wsPings, wsPongs, wsErrors },
    memory: {
      heapBeforeMb: Math.round((before.heap / 1_048_576) * 10) / 10,
      heapAfterMb: Math.round((after.heap / 1_048_576) * 10) / 10,
      heapGrowthMb: Math.round(heapGrowthMb * 10) / 10,
      rssGrowthMb: Math.round(rssGrowthMb * 10) / 10,
    },
    wsOpenAfterClose: after.ws,
    fdBefore: fdsBefore,
    fdAfter: fdsAfter,
    fdGrowth,
    thresholds: { maxHeapGrowthMb, maxRssGrowthMb, maxFdGrowth },
    samples,
  };
  console.log(JSON.stringify(result, null, 2));
  failed =
    httpErrors > 0 ||
    wsErrors > 0 ||
    after.ws !== 0 ||
    heapGrowthMb > maxHeapGrowthMb ||
    rssGrowthMb > maxRssGrowthMb ||
    (fdGrowth !== null && fdGrowth > maxFdGrowth);
} finally {
  const exited = new Promise((res) => {
    if (hub.exitCode !== null || hub.signalCode !== null) res({ code: hub.exitCode, signal: hub.signalCode });
    else hub.once("exit", (code, signal) => res({ code, signal }));
  });
  hub.kill("SIGTERM");
  exitInfo = await Promise.race([exited, sleep(5000).then(() => ({ code: null, signal: "timeout" }))]);
  if (exitInfo.signal === "timeout") hub.kill("SIGKILL");
  await sleep(300);
  linger?.terminate();
  rmSync(tmp, { recursive: true, force: true });
}

console.log(JSON.stringify({ gracefulExit: exitInfo, lingerClosed }));
if (exitInfo.code !== 0 || exitInfo.signal !== null || !lingerClosed) failed = true;
process.exit(failed ? 1 : 0);
