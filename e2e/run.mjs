/**
 * Screen tests: `npm run build && npm run test:e2e`.
 *
 * Starts a throwaway Paseo daemon and a hub on free ports, adds two quick Kiro agents if Kiro is
 * installed (otherwise only the screens that need no agents run), then checks the main screens in
 * a headless Chromium at desktop and phone sizes. Needs `paseo` on PATH and a Chromium from
 * Playwright (`npx playwright-core install chromium-headless-shell`) or PLAYWRIGHT_CHROMIUM.
 * Everything is deleted afterwards.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, existsSync, writeFileSync, readFileSync, cpSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { chromium, webkit, devices } from "playwright-core";

const root = new URL("..", import.meta.url).pathname;
const work = mkdtempSync(join(tmpdir(), "hub-e2e-"));
const children = [];
const failures = [];
let passed = 0;

const freePort = () => new Promise((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cleanup() {
  for (const c of children) try { process.kill(-c.pid, "SIGKILL"); } catch {}
  // The daemon may still be writing as it exits; try a few times.
  for (let i = 0; i < 5; i++) {
    try { rmSync(work, { recursive: true, force: true }); break; } catch { execFileSync("sleep", ["0.3"]); }
  }
}
process.on("exit", cleanup);
process.on("SIGINT", () => process.exit(130));

function chromiumPath() {
  if (process.env.PLAYWRIGHT_CHROMIUM) return process.env.PLAYWRIGHT_CHROMIUM;
  const base = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(base)) return null;
  for (const dir of readdirSync(base).filter((d) => d.startsWith("chromium_headless_shell")).sort().reverse()) {
    for (const sub of readdirSync(join(base, dir))) {
      for (const name of ["chrome-headless-shell", "headless_shell"]) {
        const p = join(base, dir, sub, name);
        if (existsSync(p)) return p;
      }
    }
  }
  return null;
}

async function check(name, fn) {
  // E2E_ONLY=text runs only the checks whose name contains it (for debugging one; deploys run all).
  if (process.env.E2E_ONLY && !name.includes(process.env.E2E_ONLY)) return;
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  ✖ ${name}\n      ${String(e.message).split("\n")[0]}`);
  }
}
const assert = (ok, msg) => { if (!ok) throw new Error(msg); };

/** A long question (two questions with described choices) put on an agent in the page's live state. */
const LONG_QUESTION = { id: "e2e-long-question", provider: "claude", name: "AskUserQuestion", kind: "question", title: "Question", input: { questions: [
  { question: "어느 환경에 배포할까요? 각 환경의 차이를 보고 골라 주세요.", header: "배포 환경", multiSelect: false, allowOther: true, options: ["개발", "스테이징", "운영", "재해복구"].map((label) => ({ label, description: `${label} 환경입니다. 설명이 두 문장 정도 붙어 있습니다.` })) },
  { question: "알림을 어디로 받을까요?", header: "알림 채널", multiSelect: true, allowOther: true, options: ["이메일", "슬랙", "푸시", "문자"].map((label) => ({ label, description: `${label}로 받습니다.` })) } ] } };
function injectQuestion({ q, id }) {
  const Orig = window.WebSocket;
  const patch = (data) => { try { const m = JSON.parse(data); const fix = (a) => { if (a && a.id === id) { a.pendingPermissions = [q]; a.requiresAttention = true; a.attentionReason = "permission"; } };
    if ((m.t === "state" || m.t === "agents") && m.agents) m.agents.forEach(fix); if (m.t === "agent") fix(m.agent); return JSON.stringify(m); } catch { return data; } };
  window.WebSocket = class extends Orig { set onmessage(fn) { super.onmessage = (ev) => fn({ data: patch(ev.data) }); } };
}
/** Where a question's 답하기 button is, against its pane and the screen. */
const questionFit = (p) => p.evaluate(() => {
  const q = document.querySelector(".permission.question"); if (!q) return null;
  const pane = q.closest(".agent-page").getBoundingClientRect();
  const btn = [...q.querySelectorAll("button")].find((b) => b.textContent.trim() === "답하기")?.getBoundingClientRect();
  const composer = q.closest(".agent-page").querySelector(".composer")?.getBoundingClientRect();
  return { btn: btn ? Math.round(btn.bottom) : null, composer: composer ? Math.round(composer.bottom) : null, pane: Math.round(pane.bottom), vh: innerHeight, scrolls: q.scrollHeight > q.clientHeight + 2 };
});

const exe = chromiumPath();
if (!exe) { console.log("Chromium not found: npx playwright-core install chromium-headless-shell"); process.exit(1); }
let hasPaseo = true;
try { execFileSync("paseo", ["--version"], { stdio: "ignore" }); } catch { hasPaseo = false; }

const token = "e2e-token-0123456789";
const hubPort = await freePort();
const B = `http://127.0.0.1:${hubPort}`;
const H = { authorization: `Bearer ${token}`, "content-type": "application/json" };
const api = async (method, path, body) => {
  const r = await fetch(B + path, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
};

// Hub
const hub = spawn("node", ["dist-server/server/index.js"], {
  cwd: root, detached: true, stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, HUB_PORT: String(hubPort), HUB_HOST: "127.0.0.1", HUB_TOKEN: token, HUB_DATA_DIR: join(work, "hub"), HUB_WEB_DIR: join(root, "dist-web"), LOG_LEVEL: "error", HUB_DATABASE_URL: "" },
});
children.push(hub);
for (let i = 0; i < 60 && !(await fetch(B + "/healthz").then((r) => r.ok, () => false)); i++) await sleep(250);

// Test daemon and agents
let agents = [];
if (hasPaseo) {
  const dPort = await freePort();
  const home = join(work, "paseo");
  mkdirSync(join(home, "agents"), { recursive: true });
  const userCfg = join(homedir(), ".paseo", "config.json");
  const cfg = existsSync(userCfg) ? JSON.parse(readFileSync(userCfg, "utf8")) : {};
  cfg.daemon = { ...(cfg.daemon ?? {}), listen: `127.0.0.1:${dPort}`, relay: { ...(cfg.daemon?.relay ?? {}), enabled: false } };
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg));
  if (existsSync(join(homedir(), ".paseo", "projects"))) cpSync(join(homedir(), ".paseo", "projects"), join(home, "projects"), { recursive: true });
  const daemon = spawn("paseo", ["daemon", "run", "--home", home], { cwd: tmpdir(), detached: true, stdio: "ignore", env: { ...process.env, PASEO_HOME: home, PASEO_LISTEN: `127.0.0.1:${dPort}`, PASEO_PASSWORD: "e2e-pw" } });
  children.push(daemon);
  await sleep(6000);
  const host = await api("POST", "/api/hosts", { label: "테스트", direct: { host: "127.0.0.1", port: dPort, password: "e2e-pw" } });
  await sleep(4000);
  // Providers report ready a little after the daemon starts.
  let providers = [];
  for (let i = 0; i < 30 && !providers.some((p) => p.provider === "kiro"); i++) {
    providers = (await api("GET", `/api/hosts/${host.id}/providers`).catch(() => [])) ?? [];
    if (!providers.some((p) => p.provider === "kiro")) await sleep(1000);
  }
  if ((providers ?? []).some((p) => p.provider === "kiro")) {
    for (const prompt of ["도구 쓰지 말고 답만: 하나", "도구 쓰지 말고 답만: 둘"]) agents.push(await api("POST", `/api/hosts/${host.id}/agents`, { provider: "kiro", model: "auto", cwd: tmpdir(), prompt, options: { auto_accept: true } }));
    for (let i = 0; i < 60; i++) {
      const st = await api("GET", "/api/state");
      if (st.agents.filter((a) => a.status !== "running" && a.status !== "initializing").length >= agents.length) break;
      await sleep(1000);
    }
    await api("PUT", `/api/hosts/${agents[0].hostId}/agents/${agents[0].agentId}/favorite`, { on: true });
  } else console.log("  (Kiro not installed: agent screens skipped)");
} else console.log("  (paseo not on PATH: agent screens skipped)");

const browser = await chromium.launch({ executablePath: exe });
// One login for the whole run: the hub allows 10 logins a minute per address, and every page below
// would otherwise log in again. Pages start signed in with this session cookie.
const loginRes = await fetch(B + "/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
const sessionValue = (loginRes.headers.get("set-cookie") ?? "").match(/^([^=]+)=([^;]*)/);
if (!sessionValue) throw new Error(`login for the screen tests failed: ${loginRes.status}`);
const storageState = { cookies: [{ name: sessionValue[1], value: decodeURIComponent(sessionValue[2]), domain: "127.0.0.1", path: "/", httpOnly: true, secure: false, sameSite: "Lax", expires: -1 }], origins: [] };
async function page(width, height, dark = false) {
  const p = await browser.newPage({ storageState, viewport: { width, height }, colorScheme: dark ? "dark" : "light" });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(B + "/");
  await p.waitForSelector(".hk-sidebar, .app-shell", { timeout: 10_000 });
  p.errors = errors;
  return p;
}
const box = (p, sel) => p.locator(sel).first().boundingBox();

await check("the login form signs in with the token and refuses a wrong one", async () => {
  const b0 = await chromium.launch({ executablePath: exe });
  const v = await b0.newPage();
  await v.goto(B + "/");
  await v.fill("input", "wrong-token-000000000000");
  await v.keyboard.press("Enter");
  await v.waitForTimeout(600);
  assert(/토큰이 맞지 않습니다/.test(await v.locator("body").innerText()), "wrong token is refused");
  await v.fill("input", token);
  await v.keyboard.press("Enter");
  await v.waitForSelector(".app-shell", { timeout: 10_000 });
  await b0.close();
});
await check("microphone is allowed for this site (말로 입력), camera and location are not", async () => {
  const pp = (await fetch(B + "/")).headers.get("permissions-policy") ?? "";
  assert(/microphone=\(self\)/.test(pp) && /camera=\(\)/.test(pp), pp);
});
console.log("hub screens");
for (const [w, h, label, dark] of [[1440, 900, "desktop", false], [1440, 900, "desktop dark", true], [390, 844, "phone", false]]) {
  const p = await page(w, h, dark);
  await check(`${label}: every page opens without errors`, async () => {
    for (const route of ["#/", "#/favorites", "#/notes", "#/ideas", "#/wiki", "#/usage", "#/hosts", "#/settings", "#/new"]) {
      await p.goto(B + "/" + route);
      await p.waitForTimeout(700);
      assert(!(await p.locator(".error-boundary, .crash").count()), `${route} crashed`);
      if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/page-${route.replace(/[#/]/g, "") || "list"}-${label.replace(/\s/g, "-")}.png` });
    }
    if (process.env.E2E_SHOTS && agents.length) {
      await p.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await p.waitForTimeout(1500);
      await p.screenshot({ path: `${process.env.E2E_SHOTS}/page-agent-${label.replace(/\s/g, "-")}.png` });
      await p.goto(B + `/#/?open=${encodeURIComponent(agents[0].hostId)}/${encodeURIComponent(agents[0].agentId)}`);
      await p.waitForTimeout(1500);
      await p.screenshot({ path: `${process.env.E2E_SHOTS}/page-pane-${label.replace(/\s/g, "-")}.png` });
    }
    assert(!p.errors.length, `page errors: ${p.errors.join(" | ")}`);
  });
  await check(`${label}: wiki create, link and backlink`, async () => {
    await api("POST", "/api/records/wiki", { title: `대상 ${label}`, content: "본문" });
    await api("POST", "/api/records/wiki", { title: `출발 ${label}`, content: `[[대상 ${label}]] 참고` });
    await p.goto(B + `/#/wiki/${encodeURIComponent(`대상-${label.replace(/\s/g, "-")}`)}`);
    await p.waitForTimeout(800);
    assert((await p.locator(".rec-backlinks").innerText()).includes(`출발 ${label}`), "backlink missing");
  });
  await check(`${label}: 자동화 settings add a schedule and a saved prompt`, async () => {
    await p.goto(B + "/#/settings");
    await p.waitForSelector(".automation");
    await p.locator(".automation input[aria-label='지시 이름']").fill(`테스트 ${label}`);
    await p.locator(".automation textarea").last().fill("테스트를 돌리고 결과만 알려줘");
    await p.locator(".automation button:text-is('지시 추가')").click();
    await p.waitForTimeout(600);
    const cfg = await api("GET", "/api/automation");
    assert(cfg.snippets.some((x) => x.title === `테스트 ${label}`), "saved prompt not stored");
  });
  if (agents.length) {
    if (w > 900 && !dark) await check(`${label}: usage widget rows tell when each limit resets`, async () => {
      // Fake limits for the widget: one account, a 5h and a weekly window.
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const soon = new Date(Date.now() + 3 * 3_600_000 + 5 * 60_000).toISOString();
      const later = new Date(Date.now() + 5 * 86_400_000).toISOString();
      await v.route("**/api/usage", (r) => r.fulfill({ json: { hosts: [{ hostId: "x", label: "집", providers: [{ providerId: "claude", displayName: "Claude (me@example.com)", status: "ok", planLabel: "Pro", windows: [{ id: "s", label: "Session", usedPct: 94, resetsAt: soon }, { id: "w", label: "Weekly", usedPct: 40, resetsAt: later }], balances: [], details: [] }] }] } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.evaluate(() => localStorage.setItem("agent-hub:usage-widget", JSON.stringify({ collapsed: false })));
      await v.reload();
      await v.waitForFunction(() => [...document.querySelectorAll(".uwd-row")].some((r) => /Session/.test(r.getAttribute("title") || "")), null, { timeout: 15_000 });
      const row = await v.locator(".uwd-row", { has: v.locator("[title*='Session']") }).first().getAttribute("title").catch(() => null)
        ?? await v.evaluate(() => [...document.querySelectorAll(".uwd-row")].map((r) => r.getAttribute("title")).find((t) => /Session/.test(t || "")));
      assert(/Session 94% · 3시간 5분 뒤 \((오늘|내일) .*\)/.test(row) && /Weekly 40% · 5일 뒤 \(/.test(row), `row tooltip: ${row}`);
      const cell = await v.evaluate(() => [...document.querySelectorAll(".uwd-row .uwd-cell")].map((c) => c.getAttribute("title")).find((t) => /Session/.test(t || "")));
      assert(/Session 94% · 3시간/.test(cell || ""), `cell tooltip: ${cell}`);
      await v.close();
    });
    if (!dark) await check(`${label}: patch notes show the hub and Paseo tabs`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.route("**/api/patchnotes/paseo", (r) => r.fulfill({ json: { latest: "9.9.9", releases: [{ tag: "v9.9.9", version: "9.9.9", date: "2026-12-08T00:00:00Z", body: "### Fixed\n- Something got fixed", url: "https://example.com/r" }], fetchedAt: null, stale: false, error: null } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + "/#/patchnotes"); await v.waitForSelector(".note-release");
      const newest = (await import(`${root}web/patchnotes.ts`).catch(() => null))?.HUB_NOTES?.[0]?.date ?? readFileSync(join(root, "web/patchnotes.ts"), "utf8").match(/date: "([^"]+)"/)[1];
      assert((await v.locator(".note-release").first().innerText()).includes(newest), `hub notes first (newest ${newest})`);
      await v.getByRole("tab", { name: "Paseo" }).click();
      await v.waitForSelector("text=Something got fixed");
      assert((await v.locator(".note-release summary").first().innerText()).includes("v9.9.9"), "paseo release title");
      await v.close();
    });
    if (w <= 900) await check(`${label}: with the keyboard open the message box sits right above it, and the app fills the screen again after`, async () => {
      const { defaultBrowserType, ...phone } = (await import("playwright-core")).devices["iPhone 15 Pro"];
      const ctx = await browser.newContext({ storageState,  ...phone, viewport: { width: w, height: h } });
      const v = await ctx.newPage();
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".composer textarea");
      const at = (kb) => v.evaluate(async (kb) => {
        // A keyboard of kb px: the visual viewport shrinks, the layout viewport does not (as on iOS).
        Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => innerHeight - kb });
        visualViewport.dispatchEvent(new Event("resize"));
        await new Promise((r) => setTimeout(r, 80));
        const c = document.querySelector(".composer").getBoundingClientRect();
        return { kb: document.documentElement.dataset.keyboard ?? null, composerBottom: Math.round(c.bottom), shell: Math.round(document.querySelector(".app-shell").getBoundingClientRect().height), visible: Math.round(visualViewport.height) };
      }, kb);
      const open = await at(340);
      assert(open.kb === "1" && open.composerBottom <= open.visible + 1 && open.shell <= open.visible + 1, `keyboard open: ${JSON.stringify(open)}`);
      const closed = await at(0);
      assert(closed.kb === null && closed.composerBottom >= h - 1 && closed.shell >= h - 1, `keyboard closed: ${JSON.stringify(closed)}`);
      await ctx.close();
    });
    if (w <= 900) await check(`${label}: at every 글자 크기 the chat reaches the bottom of the screen`, async () => {
      const { defaultBrowserType, ...phone } = (await import("playwright-core")).devices["iPhone 15 Pro"];
      for (const scale of [0.9, 1.1]) {
        const ctx = await browser.newContext({ storageState,  ...phone, viewport: { width: w, height: h } });
        const v = await ctx.newPage();
        await v.goto(B + "/"); await v.waitForSelector(".app-shell");
        await v.evaluate((s) => { const k = "agent-hub:prefs"; const p = JSON.parse(localStorage.getItem(k) || "{}"); p.scale = s; localStorage.setItem(k, JSON.stringify(p)); }, scale);
        await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.reload();
        await v.waitForSelector(".composer textarea"); await v.waitForTimeout(500);
        // Chromium reports rects on screen, zoom included: the app must end at the screen's bottom edge.
        const r = await v.evaluate(() => { const z = parseFloat(document.documentElement.style.zoom) || 1; const shell = document.querySelector(".app-shell").getBoundingClientRect(); return { z, bottom: Math.round(shell.bottom), vh: innerHeight }; });
        assert(r.z === scale && Math.abs(r.bottom - r.vh) <= 2, `scale ${scale}: app ends at ${r.bottom}px of ${r.vh}px`);
        await ctx.close();
      }
    });
    if (w <= 900) await check(`${label}: the usage table is one card per account, nothing cut off at the right`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
      await v.route("**/api/usage", (r) => r.fulfill({ json: { hosts: [{ hostId: "x", label: "집", providers: [{ providerId: "claude", displayName: "Claude (me@example.com)", status: "ok", planLabel: "Pro", windows: [{ id: "s", label: "Session", usedPct: 94, resetsAt: null }, { id: "w", label: "Weekly", usedPct: 40, resetsAt: null }, { id: "m", label: "Monthly", usedPct: 10, resetsAt: null }], balances: [], details: [] }] }] } }));
      await v.goto(B + "/#/usage"); await v.waitForSelector(".usage-tbl td.uw");
      const r = await v.evaluate(() => ({ right: Math.max(...[...document.querySelectorAll(".usage-tbl td")].map((e) => e.getBoundingClientRect().right)), vw: innerWidth, labels: [...document.querySelectorAll(".usage-tbl td.uw")].map((e) => e.dataset.label) }));
      assert(r.right <= r.vw + 1, `cells end at ${r.right} of ${r.vw}`);
      assert(["5시간", "주간", "월간"].every((l) => r.labels.includes(l)), `labels: ${r.labels.join(",")}`);
      await v.close();
    });
    if (w <= 900) await check(`${label}: the filter bar is one row (search, 필터, 선택); 필터 opens the selects`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h }, isMobile: true, hasTouch: true });
      await v.goto(B + "/"); await v.waitForSelector(".toolbar .search");
      const rows = () => v.evaluate(() => new Set([...document.querySelectorAll(".toolbar > *")].filter((e) => e.getBoundingClientRect().height).map((e) => Math.round(e.getBoundingClientRect().top))).size);
      assert((await rows()) === 1, `rows: ${await rows()}`);
      await v.locator(".toolbar .filters-toggle").click();
      assert(await v.locator(".toolbar select[aria-label='정렬']").isVisible(), "필터 shows the selects");
      await v.close();
    });
    if (agents.length && !dark && w > 900) await check(`${label}: an image in a reply shows, from the agent's folder only`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      // 1×1 PNG for any file the page asks for; a reply with a picture in the folder, one outside it, one on another site.
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
      const asked = [], outside = [];
      await v.route("**/file/raw?*", (r) => { asked.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ body: png, contentType: "image/png" }); });
      await v.route("**/agents/*/image?*", (r) => { outside.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ body: png, contentType: "image/png" }); });
      const videos = [];
      await v.route("**/agents/*/media?*", (r) => { videos.push(new URL(r.request().url()).searchParams.get("path")); return r.fulfill({ status: 404, body: "" }); });
      await v.route("**/timeline*", async (r) => {
        const res = await r.fetch(); const j = await res.json();
        j.entries = [...(j.entries ?? []),
          { timestamp: new Date().toISOString(), item: { type: "tool_call", callId: "e2e-read-1", name: "read", status: "completed", detail: { type: "read", filePath: "shots/read.png" } } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "읽었습니다." } },
          { timestamp: new Date().toISOString(), item: { type: "tool_call", callId: "e2e-read-2", name: "Read", status: "completed", detail: { type: "read", filePath: "shots/twice.png", content: "[image]" } } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "![Image](shots/copy.png)" } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "[모바일 화면으로 보기 · 5초 영상](sandbox:/mnt/data/scroll.webm)" } },
          { timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "결과입니다.\n\n![차트](out/chart.png)\n\n밖: ![x](sandbox:/mnt/data/x.png) 막힘: ![z](../z.png) 웹: ![y](https://example.com/y.png)\n\n저장: `out/chart.png`" } }];
        return r.fulfill({ json: j });
      });
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".md-image img", { timeout: 15_000 }); await v.waitForTimeout(400);
      await v.waitForTimeout(600);
      // A read tool's picture shows under its line; one the next reply already shows is not repeated.
      assert((await v.locator(".tool-image .md-image img").count()) === 1, "one preview under a read tool");
      assert((await v.locator(".md-image img").count()) === 4, `pictures: ${await v.locator(".md-image img").count()} (read, reply copy, folder, outside)`);
      assert(asked.length >= 1 && asked.every((p) => ["out/chart.png", "shots/read.png", "shots/copy.png"].includes(p)) && !asked.includes("shots/twice.png"), `files asked for: ${asked.join(", ")}`);
      assert(outside.length >= 1 && outside.every((p) => p === "/mnt/data/x.png"), `outside asked for: ${outside.join(", ")}`);
      assert(/열 수 없습니다/.test(await v.locator(".md-image-missing").first().innerText()), "a .. path says it cannot open");
      assert((await v.locator("a.md-image-link").getAttribute("href")) === "https://example.com/y.png", "another site stays a link");
      // A link to a video ([설명](sandbox:/…/x.webm)) is a player with its label, loading through the hub.
      // (The stub answers 404, so the player turns into "파일을 열 수 없습니다" with its label: both count.)
      const vid = await v.locator(".md-video, .md-image-missing", { hasText: "5초 영상" }).count();
      assert(vid === 1, "video link becomes a player (or says it cannot open), with its label");
      assert(videos.includes("/mnt/data/scroll.webm"), `video asked for: ${videos.join(", ")}`);
      await v.locator(".md-image-peek").first().click();
      assert(await v.locator("dialog.image-zoom img").isVisible(), "보기 opens it large");
      await v.close();
    });
    if (agents.length && !dark && w > 900) await check(`${label}: files panel plays audio, shows a PDF, and finds text inside a file`, async () => {
      const dir = join(work, "files"); mkdirSync(dir, { recursive: true });
      // One second of a 440 Hz tone (16-bit mono WAV), a one-page PDF, and a text file with three hits.
      const n = 8000, wav = Buffer.alloc(44 + n * 2);
      wav.write("RIFF", 0); wav.writeUInt32LE(36 + n * 2, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(n * 2, 40);
      for (let i = 0; i < n; i++) wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 8000) * 8000), 44 + i * 2);
      writeFileSync(join(dir, "tone.wav"), wav);
      writeFileSync(join(dir, "doc.pdf"), "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
      writeFileSync(join(dir, "notes.txt"), Array.from({ length: 300 }, (_, i) => (i === 10 || i === 150 || i === 290 ? `line ${i} Needle here` : `line ${i}`)).join("\n"));
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.goto(B + `/#/?open=${agents[0].hostId}/${agents[0].agentId}/files`);
      await v.waitForSelector(".files-panel .file-row", { timeout: 15_000 });
      const into = async (name) => { await v.fill(".files-panel input[placeholder='이 폴더에서 찾기']", name); await v.locator(".file-row", { hasText: name }).first().click(); };
      await into(work.split("/").pop()); await v.waitForTimeout(400); await into("files");
      await v.waitForFunction(() => document.querySelector(".files-panel input[placeholder='이 폴더에서 찾기']")?.value === "", null, { timeout: 5000 }).catch(() => { throw new Error("the folder filter clears in a new folder"); });
      await v.waitForSelector(".file-row:has-text('tone.wav')");
      await v.locator(".file-row", { hasText: "tone.wav" }).click();
      await v.waitForSelector("audio.file-audio");
      const dur = await v.evaluate(() => new Promise((r) => { const a = document.querySelector("audio.file-audio"); if (a.readyState >= 1) r(a.duration); a.onloadedmetadata = () => r(a.duration); a.onerror = () => r(-1); setTimeout(() => r(-2), 8000); }));
      assert(Math.abs(dur - 1) < 0.05, `audio duration ${dur}`);
      await v.locator(".files-head button[aria-label='목록으로']").click();
      await v.locator(".file-row", { hasText: "doc.pdf" }).click();
      await v.waitForSelector("iframe.file-pdf");
      const pdf = await v.evaluate(async () => { const r = await fetch(document.querySelector("iframe.file-pdf").src); return { type: r.headers.get("content-type"), csp: r.headers.get("content-security-policy"), xfo: r.headers.get("x-frame-options"), disp: r.headers.get("content-disposition") }; });
      assert(pdf.type === "application/pdf" && /frame-ancestors 'self'/.test(pdf.csp) && /default-src 'none'/.test(pdf.csp) && pdf.xfo === "SAMEORIGIN" && /^inline/.test(pdf.disp), JSON.stringify(pdf));
      const main = await v.evaluate(async () => (await fetch("./")).headers.get("x-frame-options"));
      assert(main === "DENY", `the app itself still refuses frames: ${main}`);
      await v.locator(".files-head button[aria-label='목록으로']").click();
      await v.locator(".file-row", { hasText: "notes.txt" }).click();
      await v.waitForSelector(".file-text");
      await v.locator(".files-head button[aria-label='파일 안에서 찾기']").click();
      await v.fill(".file-find input", "needle");
      await v.waitForFunction(() => document.querySelector(".file-find-count")?.textContent === "1/3");
      await v.keyboard.press("Enter");
      await v.waitForFunction(() => document.querySelector(".file-find-count")?.textContent === "2/3");
      const seen = await v.evaluate(() => { const l = document.querySelector(".file-line.hit"); const b = document.querySelector(".file-body").getBoundingClientRect(); const r = l.getBoundingClientRect(); return { ln: l.dataset.ln, marks: document.querySelectorAll(".file-text mark").length, inView: r.top >= b.top && r.bottom <= b.bottom }; });
      assert(seen.ln === "150" && seen.marks === 3 && seen.inView, JSON.stringify(seen));
      await v.close();
    });
    if (agents.length > 1 && !dark) await check(`${label}: 정렬 orders the cards in a box, and dragging a card switches to 직접 정한 순서`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.goto(B + "/"); await v.waitForSelector(".board .agent-card");
      // Phones fold the selects behind 필터.
      if (await v.locator(".toolbar .filters-toggle").isVisible()) await v.locator(".toolbar .filters-toggle").click();
      const sortSel = v.locator(".toolbar select[aria-label='정렬']");
      assert((await sortSel.inputValue()) === "manual", "starts at 직접 정한 순서");
      assert((await v.locator(".order-reset").count()) === 0, "no 최근순 button");
      const titles = () => v.locator(".board.unmapped .agent-card .agent-card-title").allInnerTexts();
      await sortSel.selectOption("name"); await v.waitForTimeout(300);
      const byName = await titles();
      assert(byName.length >= 2 && [...byName].sort((a, b) => a.localeCompare(b, "ko")).join("|") === byName.join("|"), `name order: ${byName.join(" | ")}`);
      await sortSel.selectOption("recent"); await v.waitForTimeout(200);
      assert((await v.evaluate(() => JSON.parse(localStorage.getItem("agent-hub:prefs")).cardSort)) === "recent", "kept in prefs");
      // Drag the last card to the top of its box: the sort becomes 직접 정한 순서.
      const cards = v.locator(".board.unmapped .agent-card");
      await cards.last().dragTo(cards.first(), { targetPosition: { x: 20, y: 5 } });
      await v.waitForTimeout(800);
      assert((await sortSel.inputValue()) === "manual", `after a drag: ${await sortSel.inputValue()}`);
      await v.close();
    });
    if (agents.length > 1) await check(`${label}: a long question keeps 답하기 and the message box on screen, and scrolls inside`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h }, colorScheme: dark ? "dark" : "light" });
      await v.addInitScript(injectQuestion, { q: LONG_QUESTION, id: agents[0].agentId });
      const open = agents.slice(0, 2).map((a) => `${encodeURIComponent(a.hostId)}/${encodeURIComponent(a.agentId)}`).join(",");
      for (const r of w > 900 ? [`#/?open=${open}`, `#/agent/${agents[0].hostId}/${agents[0].agentId}`] : [`#/agent/${agents[0].hostId}/${agents[0].agentId}`]) {
        await v.goto(B + "/" + r); await v.waitForSelector(".permission.question", { timeout: 15_000 }); await v.waitForTimeout(400);
        const m = await questionFit(v);
        assert(m && m.btn && m.btn <= Math.min(m.pane, m.vh) && m.composer && m.composer <= Math.min(m.pane, m.vh) + 1 && m.scrolls, `${r}: ${JSON.stringify(m)}`);
      }
      assert((await v.locator(".card-permission-text").first().innerText().catch(() => "질문:")).startsWith("질문:"), "card says what it asks");
      await v.close();
    });
    if (w > 900 && agents.length > 1) await check(`${label}: a pane's ✕ is at the top right of its title row, also in narrow side-by-side panes`, async () => {
      const open = agents.slice(0, 2).map((a) => `${encodeURIComponent(a.hostId)}/${encodeURIComponent(a.agentId)}`).join(",");
      await p.goto(B + `/#/?open=${open}`); await p.waitForTimeout(1500);
      const heads = await p.evaluate(() => [...document.querySelectorAll(".agent-page.pane .agent-head")].map((h) => {
        const hb = h.getBoundingClientRect(), c = h.querySelector(".pane-close")?.getBoundingClientRect(), t = h.querySelector(".agent-head-main").getBoundingClientRect();
        const others = [...h.querySelectorAll(".pane-actions > *")].map((e) => e.getBoundingClientRect().right);
        return c ? { right: Math.round(hb.right - c.right), dy: Math.round(c.top - t.top), rightmost: others.every((r) => r <= c.right + 1) } : null;
      }));
      assert(heads.length === 2 && heads.every((x) => x && x.right <= 16 && Math.abs(x.dy) <= 8 && x.rightmost), `✕ placement: ${JSON.stringify(heads)}`);
    });
    if (w > 900 && !dark) await check(`${label}: focusing the message box loads the agent on its host once`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      let calls = 0;
      await v.route("**/agents/*/warm", (r) => { calls += 1; return r.fulfill({ json: { started: true } }); });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      const box = v.locator(".composer textarea");
      await box.waitFor();
      await box.focus(); await v.waitForTimeout(300);
      assert(calls === 1, `warm on focus: ${calls}`);
      await box.blur(); await box.focus(); await v.waitForTimeout(300);
      assert(calls === 1, `not again right away: ${calls}`);
      await v.close();
    });
    if (w > 900 && !dark) await check(`${label}: a large photo is made smaller before it is sent, a small one is not`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const make = (W, H, q) => v.evaluate(async ([W, H, q]) => {
        const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d");
        for (let i = 0; i < 200; i++) { x.fillStyle = `hsl(${(i * 7) % 360},50%,${20 + (i % 50)}%)`; x.beginPath(); x.arc(Math.random() * W, Math.random() * H, 20 + Math.random() * 300, 0, 7); x.fill(); }
        const d = x.getImageData(0, 0, W, H); for (let i = 0; i < d.data.length; i += 4) { const n = (Math.random() - 0.5) * 30; d.data[i] += n; d.data[i + 1] += n; d.data[i + 2] += n; } x.putImageData(d, 0, 0);
        const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", q));
        const bytes = new Uint8Array(await blob.arrayBuffer()); let bin = ""; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(bin);
      }, [W, H, q]);
      let sent = null;
      await v.route("**/agents/*/send", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, queued: false } }); });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".composer textarea");
      const attach = async (b64, name) => { await v.locator(".composer-attach input[type=file]").setInputFiles({ name, mimeType: "image/jpeg", buffer: Buffer.from(b64, "base64") }); await v.waitForSelector(".composer-thumb"); };
      const big = await make(4032, 3024, 0.95);
      assert(big.length * 0.75 > 2_000_000, `test photo should be large: ${big.length * 0.75}`);
      await attach(big, "big.jpg");
      await v.locator(".composer textarea").fill("사진");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      await v.waitForFunction(() => true); for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.length === 1, "one image sent");
      const out = sent.images[0];
      assert(out.data.length < 1_400_000, `sent ${(out.data.length / 1e6).toFixed(2)} MB of base64, original ${(big.length / 1e6).toFixed(2)}`);
      const dims = await v.evaluate((d) => new Promise((res) => { const i = new Image(); i.onload = () => res([i.width, i.height]); i.src = "data:image/jpeg;base64," + d; }), out.data);
      assert(Math.max(...dims) === 2048 && dims[0] / dims[1] > 1.3 && dims[0] / dims[1] < 1.36, `sent size ${dims}`);
      assert(sent.thumbs?.length === 1 && sent.thumbs[0].startsWith("data:image/jpeg"), "preview kept for the hub");
      // A small picture goes up untouched.
      sent = null;
      const small = await make(800, 600, 0.8);
      await attach(small, "small.jpg");
      await v.locator(".composer textarea").fill("작은 사진");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 40 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.[0]?.data === small, "small picture is sent as it is");
      assert((await v.locator(".image-original").count()) === 0, "no 원본 toggle when nothing was made smaller");
      // The original can be chosen for a message.
      sent = null;
      await attach(big, "big2.jpg");
      const toggle = v.locator(".image-original");
      await toggle.waitFor();
      assert(/원본으로\?/.test(await toggle.innerText()), "offers the original");
      await toggle.click();
      assert(/원본으로 보내기 · \d+\.\dMB/.test(await toggle.innerText()), `shows the size: ${await toggle.innerText()}`);
      await v.locator(".composer textarea").fill("원본");
      await v.getByRole("button", { name: "보내기", exact: true }).click();
      for (let i = 0; i < 60 && !sent; i++) await v.waitForTimeout(100);
      assert(sent?.images?.[0]?.data === big, "the original is sent byte for byte");
      sent = null;
      await attach(big, "big3.jpg");
      assert(/원본으로\?/.test(await v.locator(".image-original").innerText()), "the choice does not carry over to the next message");
      await v.close();
    });
    if (!dark) await check(`${label}: subagents show beside 자동 허용 and open their conversation`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const sub = { id: "s1", parentSubagentId: null, provider: "claude", title: "코드 훑어보기", description: null, subtitle: null, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      let none = false;
      await v.route("**/subagents", (r) => r.fulfill({ json: { subagents: none ? [] : [sub] } }));
      await v.route("**/subagents/s1/timeline*", (r) => r.fulfill({ json: { entries: [{ seq: 1, timestamp: new Date().toISOString(), item: { type: "user_message", text: "파일 세 개를 읽어라" } }, { seq: 2, timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "세 파일을 읽었습니다" } }], hasOlder: false, error: null } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      const chip = v.locator(".subagents-chip");
      await chip.waitFor({ timeout: 15_000 });
      assert((await chip.getAttribute("aria-label")).includes("1개"), "chip counts subagents");
      await chip.click();
      await v.locator(".subagent-item", { hasText: "코드 훑어보기" }).click();
      await v.waitForSelector("text=세 파일을 읽었습니다");
      assert(await v.locator(".subagents-panel").isVisible(), "conversation inside the panel");
      const box = await v.locator(".subagents-panel").boundingBox();
      assert(box.x >= 0 && box.x + box.width <= w + 1, `panel fits the screen: ${JSON.stringify(box)}`);
      await v.close();
      // An agent without subagents has no chip.
      const q = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await q.route("**/subagents", (r) => r.fulfill({ json: { subagents: [] } }));
      await q.goto(B + "/"); await q.waitForSelector(".app-shell");
      await q.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await q.waitForSelector(".pane-actions, .agent-head");
      await q.waitForTimeout(800);
      assert((await q.locator(".subagents-chip").count()) === 0, "no chip without subagents");
      await q.close();
    });
    await check(`${label}: 테마 색 changes the accent and is kept after a reload`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h }, colorScheme: dark ? "dark" : "light" });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + "/#/settings"); await v.waitForSelector(".accent-picker");
      const accent = () => v.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--hk-color-accent-bg").trim());
      const before = await accent();
      await v.locator(".accent-picker label", { hasText: "세이지" }).click();
      await v.waitForTimeout(200);
      assert((await v.evaluate(() => document.documentElement.dataset.accent)) === "sage", "data-accent=sage");
      const after = await accent();
      assert(after && after !== before, `accent color changed (${before} → ${after})`);
      await v.reload(); await v.waitForSelector(".app-shell"); await v.waitForTimeout(300);
      assert((await v.evaluate(() => document.documentElement.dataset.accent)) === "sage", "kept after reload");
      await v.goto(B + "/#/settings"); await v.waitForSelector(".accent-picker");
      await v.locator(".accent-picker label", { hasText: "클래식 블루" }).click(); await v.waitForTimeout(200);
      assert((await v.evaluate(() => document.documentElement.dataset.accent)) === undefined, "classic has no attribute");
      await v.close();
    });
    if (!dark) await check(`${label}: a new hub release is marked 새 on the patch notes menu until opened`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.evaluate(() => localStorage.setItem("agent-hub:patchnotes-seen", JSON.stringify({ id: "11/01|older" })));
      await v.goto(B + "/#/settings"); await v.reload(); await v.waitForSelector(".app-shell");
      if (w <= 900) await v.click("[data-hk-action=nav-toggle]");
      const item = v.locator("a.hk-nav__item", { hasText: "패치노트" });
      await item.waitFor();
      assert(/새/.test(await item.innerText()), "badge shown for an unseen release");
      await item.click(); await v.waitForSelector(".note-release");
      await v.waitForTimeout(300);
      if (w <= 900) await v.click("[data-hk-action=nav-toggle]");
      assert(!/새/.test(await v.locator("a.hk-nav__item", { hasText: "패치노트" }).innerText()), "badge gone after opening");
      await v.close();
    });
    if (w > 900 && !dark) await check(`${label}: hosts page can check every host's versions`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.route("**/api/patchnotes/paseo", (r) => r.fulfill({ json: { latest: "9.9.9", releases: [], fetchedAt: null, stale: false, error: null } }));
      await v.route("**/api/hosts/*/info", (r) => r.fulfill({ json: { version: "1.0.0", startedAt: null, relay: false, tailscale: null, providers: [{ provider: "codex", available: true, version: "1.2.3", canUpdate: true }] } }));
      await v.route("**/api/hosts/*/maintain", (r) => r.fulfill({ json: { result: { status: "available", versions: ["1.3.0"] } } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + "/#/hosts"); await v.waitForSelector(".host-updates");
      const btn = v.getByRole("button", { name: "전체 확인" });
      await btn.waitFor(); await v.waitForFunction(() => !document.querySelector(".host-updates button[disabled]"), null, { timeout: 15_000 });
      await btn.click();
      await v.waitForSelector(".host-updates-row");
      const text = await v.locator(".host-updates").innerText();
      assert(/Paseo v1\.0\.0/.test(text) && /→ v9\.9\.9/.test(text) && /codex/.test(text) && /→ 1\.3\.0/.test(text), text);
      await v.close();
    });
    await check(`${label}: hosts page shows the link's response time`, async () => {
      for (let i = 0; i < 20 && !(await api("GET", "/api/state")).hosts[0]?.health?.latencyMs; i++) await sleep(500);
      await p.goto(B + "/#/hosts");
      await p.waitForSelector(".host-health");
      const t = await p.locator(".host-health").first().innerText();
      assert(/응답 \d+ms/.test(t) && /연결/.test(t), `health line: ${t}`);
      if (process.env.E2E_SHOTS) await p.locator(".host-card").first().screenshot({ path: `${process.env.E2E_SHOTS}/host-${label.replace(/\s/g, "-")}.png` });
    });
    await check(`${label}: 프로바이더 새로고침 lists the models again`, async () => {
      await p.goto(B + "/#/hosts");
      await p.locator(".host-card button:text-is('프로바이더 새로고침')").first().click();
      await p.waitForSelector(".host-providers", { timeout: 60_000 });
      const t = await p.locator(".host-providers").first().innerText();
      assert(/Kiro[^·]* \d+/.test(t), `after refresh: ${t}`);
    });
    await check(`${label}: 지시 모음 puts a saved prompt into the message box`, async () => {
      await p.goto(B + "/#/");
      await p.waitForSelector(".agent-card");
      await p.locator(".agent-card").first().click();
      await p.waitForSelector(".composer textarea, textarea[placeholder='메시지']");
      await p.locator(".snippet-picker > button").first().click();
      await p.locator(".snippet-list button").first().click();
      const v = await p.locator("textarea[placeholder='메시지']").first().inputValue();
      assert(v.includes("테스트를 돌리고"), `box has: ${v}`);
      await p.locator("textarea[placeholder='메시지']").first().fill("");
    });
    await check(`${label}: bottom-right widgets sit flush in the corner`, async () => {
      await p.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith("agent-hub:float-")) localStorage.removeItem(k); });
      await p.goto(B + "/#/");
      await p.waitForSelector(".agent-card");
      await p.waitForTimeout(800);
      const main = await box(p, ".hk-main");
      const gaps = await p.evaluate(() => [...document.querySelectorAll(".dock-area > .dock")].map((e) => { const r = e.getBoundingClientRect(); const m = e.closest(".hk-main").getBoundingClientRect(); return [Math.round(m.right - r.right), Math.round(m.bottom - r.bottom), Math.round(r.width)]; }));
      assert(gaps.length >= 2, `widgets: ${JSON.stringify(gaps)}`);
      const minBottom = Math.min(...gaps.map((g) => g[1]));
      assert(minBottom >= 8 && minBottom <= 16, `bottom gap ${minBottom} (main ${main?.height})`);
      assert(gaps.every((g) => g[2] >= 50), `a widget was squeezed: ${JSON.stringify(gaps)}`);
    });
    await check(`${label}: a widget drags, 정렬 puts it back`, async () => {
      const head = p.locator(".dock.favorites .dock-head");
      const r = await head.boundingBox();
      await p.mouse.move(r.x + 20, r.y + 8);
      await p.mouse.down();
      await p.mouse.move(r.x - 120, r.y - 200, { steps: 6 });
      await p.mouse.up();
      assert(await p.locator(".dock.favorites.floating").count(), "did not float");
      await p.locator(".arrange-chip").click();
      await p.waitForTimeout(300);
      assert(!(await p.locator(".dock.floating").count()), "정렬 did not put it back");
    });
    await check(`${label}: opening a chat shows the reply, widgets stay in the list corner`, async () => {
      await p.locator(".agent-card").first().click();
      await p.waitForSelector(".msg.assistant", { timeout: 15_000 });
      if (w > 900) {
        await p.waitForTimeout(500);
        // Default (목록 쪽): the widgets stay in the list's bottom corner with a pane open.
        const bottoms = await p.evaluate(() => [...document.querySelectorAll(".hk-main > .dock-area > .dock")].map((e) => Math.round(e.closest(".hk-main").getBoundingClientRect().bottom - e.getBoundingClientRect().bottom)));
        assert(bottoms.length && Math.min(...bottoms) <= 16, `widgets left the list corner: ${bottoms}`);
      }
    });
    await check(`${label}: each favorite picks who hears about it (알릴 곳)`, async () => {
      await api("PUT", "/api/favorites/config", { notify: true, routes: [] });
      // agents[1] goes in the chat tabs; it must not be a favorite (the groups stay apart).
      await api("PUT", `/api/hosts/${agents[1].hostId}/agents/${agents[1].agentId}/favorite`, { on: true });
      await api("PUT", "/api/boards/controller", { hostId: agents[1].hostId, agentId: agents[1].agentId });
      const boards = await api("GET", "/api/boards");
      assert(!boards.favorites.includes(`${agents[1].hostId}:${agents[1].agentId}`) && boards.controllers.includes(`${agents[1].hostId}:${agents[1].agentId}`), `groups mixed: ${JSON.stringify(boards)}`);
      await p.goto(B + "/#/favorites");
      await p.waitForSelector(".fav-rows li");
      const first = p.locator(".fav-rows li").first();
      await first.locator(".fav-expand").click();
      const chatName = await first.locator(".fav-detail select[aria-label='알릴 에이전트'] optgroup[label='대화창 에이전트'] option").first().innerText();
      assert(chatName.length > 0, "the chat agent is not offered as a receiver");
      await first.locator(".fav-detail select[aria-label='알릴 에이전트']").selectOption({ label: chatName });
      await p.waitForTimeout(600);
      await first.locator(".fav-detail .fav-kinds button:text-is('작업 끝남')").click();
      await p.waitForTimeout(600);
      const cfg = await api("GET", "/api/favorites/config");
      assert(cfg.routes.length === 1 && cfg.routes[0].kinds.finished === false && cfg.routes[0].kinds.error === true, `routes: ${JSON.stringify(cfg.routes)}`);
      assert(/→/.test(await first.locator(".fav-host").innerText()), "row does not show where it goes");
      await p.locator(".fav-switch input").uncheck();
      await p.waitForTimeout(500);
      assert((await api("GET", "/api/favorites/config")).notify === false, "switch did not turn off");
      const titles = await p.locator(".fav-rows .fav-title").allInnerTexts();
      assert(!titles.some((t) => t.trim() === chatName.trim()), `the chat agent shows in the favorites list: ${titles}`);
      await api("PUT", "/api/favorites/config", { notify: true, routes: [] });
      await api("DELETE", `/api/boards/controllers/${encodeURIComponent(`${agents[1].hostId}:${agents[1].agentId}`)}`, {});
      if (process.env.E2E_SHOTS) await p.locator(".fav-list").screenshot({ path: `${process.env.E2E_SHOTS}/favorites-${label.replace(/\s/g, "-")}.png` });
    });
    if (w > 900) await check(`${label}: closing a terminal asks, 화면만 닫기 keeps it, 터미널도 끄기 stops it`, async () => {
      await p.goto(B + "/#/");
      await p.waitForSelector(".agent-card");
      const opened = await p.locator(".agent-card").first().getAttribute("data-agent");
      const st = await api("GET", "/api/state");
      const ag = st.agents.find((x) => `${x.hostId}:${x.id}` === opened);
      const wsPath = `/api/hosts/${ag.hostId}/workspaces/${ag.workspaceId}/terminals`;
      for (const t of await api("GET", wsPath)) await api("DELETE", `/api/hosts/${ag.hostId}/terminals/${t.id}`);
      await p.locator(".agent-card").first().click();
      await p.waitForSelector(".msg.assistant");
      await p.locator(".pane a[aria-label='터미널']").first().click();
      await p.locator(".terminal-tabs >> text=+ 새 터미널").click();
      await p.waitForSelector(".xterm", { timeout: 10_000 });
      let made = [];
      for (let i = 0; i < 20 && made.length !== 1; i++) {
        made = await api("GET", wsPath);
        if (made.length !== 1) await sleep(500);
      }
      assert(made.length === 1, `terminal not created (${made.length}; panel: ${(await p.locator(".terminal-panel").innerText()).slice(0, 80)})`);
      // × on the terminal pane asks; 화면만 닫기 leaves it running.
      await p.locator(".tool-pane .tool-head a[aria-label='닫기']").click();
      await p.waitForSelector(".term-close-dialog");
      if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/term-close-${label.replace(/\s/g, "-")}.png` });
      await p.locator(".term-close-dialog button:text-is('화면만 닫기')").click();
      await p.waitForTimeout(600);
      assert(!(await p.locator(".tool-pane").count()), "pane still open");
      assert((await api("GET", wsPath)).length === 1, "terminal should still run");
      assert((await p.locator(".term-count").first().innerText()) === "1", "count badge missing");
      // Open again: the same terminal is there; close and stop it.
      await p.locator(".pane a[aria-label='터미널']").first().click();
      await p.waitForSelector(".terminal-tabs .chip.active");
      await p.locator(".tool-pane .tool-head a[aria-label='닫기']").click();
      await p.locator(".term-close-dialog button:text-is('터미널도 끄기')").click();
      await p.waitForTimeout(1500);
      assert((await api("GET", wsPath)).length === 0, "terminal not stopped");
      assert(!(await p.locator(".term-count").count()), "count badge should be gone");
    });
    if (w > 900) await check(`${label}: a waiting message is edited with Enter`, async () => {
      const { hostId, agentId } = agents[1];
      await api("POST", `/api/hosts/${hostId}/agents/${agentId}/send`, { text: "셸에서 sleep 25 를 실행하고 끝나면 '끝' 이라고만 답해" });
      for (let i = 0; i < 30 && (await api("GET", "/api/state")).agents.find((a) => a.id === agentId)?.status !== "running"; i++) await sleep(500);
      await api("POST", `/api/hosts/${hostId}/agents/${agentId}/send`, { text: "대기 중인 메시지", behavior: "queue", oneByOne: true });
      await p.goto(B + `/#/agent/${hostId}/${agentId}`);
      await p.waitForSelector(".queued-msg", { timeout: 10_000 });
      await p.locator(".queued-msg button:text-is('수정')").first().click();
      const box = p.locator(".queued-msg.editing textarea");
      await box.fill("엔터로 고친 메시지");
      await box.press("Enter");
      await p.waitForTimeout(800);
      assert(!(await p.locator(".queued-msg.editing").count()), "Enter did not save");
      assert((await p.locator(".queued-msg").first().innerText()).includes("엔터로 고친 메시지"), "text not changed");
      await api("POST", `/api/hosts/${hostId}/agents/${agentId}/stop`, {}).catch(() => {});
    });
    if (w > 900 && !dark) await check(`${label}: 말하기 puts speech into the box, 읽기 reads a reply`, async () => {
      // No microphone or speakers here: a fake recogniser says one sentence; a fake speaker records.
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      v.errs = []; v.on("pageerror", (e) => v.errs.push(e.message)); v.on("console", (m) => m.type() === "error" && v.errs.push(m.text()));
      await v.addInitScript(() => {
        window.__spoken = [];
        class FakeRec { start() { setTimeout(() => { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: "테스트 돌려줘" }], { isFinal: true })] }); setTimeout(() => this.onend?.(), 50); }, 100); } stop() { this.onend?.(); } abort() {} }
        window.webkitSpeechRecognition = FakeRec;
        window.SpeechRecognition = FakeRec;
        // The mic prompt: allowed unless the test says it was refused.
        navigator.mediaDevices.getUserMedia = async () => { if (window.__deny) throw new DOMException("denied", "NotAllowedError"); return { getTracks: () => [] }; };
        window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
        Object.defineProperty(window, "speechSynthesis", { value: { speak: (u) => { window.__spoken.push(u.text); setTimeout(() => u.onend?.(), 10); }, cancel() {}, getVoices: () => [] } });
      });
      await v.goto(B + "/");
      await v.waitForSelector(".app-shell", { timeout: 10_000 }).catch(async () => { throw new Error(`no shell after login: ${(await v.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 200)} | ${v.errs.join(" | ").slice(0, 300)}`); });
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await v.waitForSelector(".msg.assistant", { timeout: 15_000 }).catch(async (e) => { throw new Error(`no reply on screen: ${(await v.locator(".agent-page").innerText()).replace(/\s+/g, " ").slice(0, 300)}`); });
      await v.locator(".composer-mic").click();
      await v.waitForTimeout(500);
      const boxText = await v.locator("textarea[placeholder='메시지'], textarea[placeholder='말씀하세요…']").first().inputValue();
      assert(boxText.includes("테스트 돌려줘"), `box: "${boxText}" mic=${await v.locator(".composer-mic").count()} err=${await v.locator(".composer .error").allInnerTexts()} pageerrors=${v.errs?.join("|")}`);
      // Refused in the browser: a clear message instead of nothing.
      await v.locator("textarea[placeholder='메시지']").first().fill("");
      await v.evaluate(() => (window.__deny = true));
      await v.locator(".composer-mic").click();
      await v.waitForTimeout(300);
      const err = await v.locator(".composer .error").first().innerText().catch(() => "");
      assert(/마이크가 막혀/.test(err), `no message when refused: ${err}`);
      await v.locator(".msg.assistant").last().hover();
      if (process.env.E2E_SHOTS) await v.locator(".agent-page").first().screenshot({ path: `${process.env.E2E_SHOTS}/voice.png` });
      await v.locator(".msg.assistant").last().locator("button[aria-label='읽어주기']").click();
      await v.waitForTimeout(300);
      const spoken = await v.evaluate(() => window.__spoken.join(" "));
      assert(spoken.length > 0, "nothing was read");
      await v.close();
    });
    if (w > 900) await check(`${label}: widgets turn off, and sit on the chat side above the message box when chosen`, async () => {
      const setW = (v) => p.evaluate((v) => { const pr = JSON.parse(localStorage.getItem("agent-hub:prefs") || "{}"); pr.widgets = v; localStorage.setItem("agent-hub:prefs", JSON.stringify(pr)); }, v);
      await setW({ show: false });
      await p.goto(B + "/#/"); await p.reload(); await p.waitForSelector(".agent-card"); await p.waitForTimeout(600);
      assert(!(await p.locator(".dock-area").count()), "widgets still shown when off");
      await setW({ show: true, side: "chat" });
      await p.reload(); await p.waitForSelector(".agent-card");
      await p.locator(".agent-card").first().click();
      await p.waitForSelector(".pane .composer");
      await p.waitForTimeout(800);
      const area = await p.locator(".dock-area.dock-area--chat").boundingBox();
      const composer = await p.locator(".pane .composer").last().boundingBox();
      const pane = await p.locator(".panes").boundingBox();
      assert(area && composer && pane, "chat-side widgets missing");
      assert(area.y + area.height <= composer.y + 2, `widgets cover the message box (${area.y + area.height} > ${composer.y})`);
      assert(area.x >= pane.x - 2, "widgets are not on the chat side");
      if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/widgets-chat-${label.replace(/\s/g, "-")}.png` });
      await setW({ show: true, side: "list" });
    });
    if (w <= 900) await check(`${label}: no input is under 16px on screen, even with small text (iOS would zoom in)`, async () => {
      const z = await browser.newPage({ storageState, viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
      await z.goto(B + "/"); await z.waitForSelector(".app-shell");
      await z.evaluate(() => { const pr = JSON.parse(localStorage.getItem("agent-hub:prefs") || "{}"); pr.scale = 0.9; localStorage.setItem("agent-hub:prefs", JSON.stringify(pr)); localStorage.setItem("agent-hub:scratch", JSON.stringify({ open: true })); });
      const small = [];
      for (const r of ["#/", `#/agent/${agents[0].hostId}/${agents[0].agentId}`, "#/favorites", "#/notes", "#/settings", "#/new"]) {
        await z.goto(B + "/" + r); await z.reload(); await z.waitForTimeout(1200);
        small.push(...(await z.evaluate(() => { const zoom = Number(getComputedStyle(document.documentElement).zoom || 1); return [...document.querySelectorAll("textarea, input:not([type=checkbox]):not([type=file]), select")].filter((e) => e.getClientRects().length && parseFloat(getComputedStyle(e).fontSize) * zoom < 15.9).map((e) => `${location.hash} ${e.getAttribute("placeholder") || e.tagName}`); })));
      }
      await z.close();
      assert(!small.length, `small inputs: ${small.slice(0, 5).join(", ")}`);
    });
    if (w <= 900) await check(`${label}: with the keyboard open the chat fits the visible area`, async () => {
      const k = await browser.newPage({ storageState, viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
      await k.addInitScript(() => {
        // A visualViewport we can shrink like the iOS keyboard does.
        const vv = new EventTarget();
        vv.height = innerHeight; vv.width = innerWidth; vv.offsetTop = 0; vv.scale = 1;
        Object.defineProperty(window, "visualViewport", { value: vv });
        window.__keyboard = (open) => { vv.height = open ? innerHeight - 330 : innerHeight; vv.dispatchEvent(new Event("resize")); };
      });
      await k.goto(B + "/"); await k.waitForSelector(".app-shell");
      await k.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await k.waitForSelector(".composer textarea");
      await k.evaluate(() => window.__keyboard(true));
      await k.waitForTimeout(200);
      const r = await k.evaluate(() => ({ flag: document.documentElement.dataset.keyboard, bottom: document.querySelector(".composer").getBoundingClientRect().bottom, vh: window.visualViewport.height, docW: document.documentElement.scrollWidth, vw: innerWidth }));
      assert(r.flag === "1" && Math.abs(r.bottom - r.vh) <= 4, `message box bottom ${r.bottom} vs visible ${r.vh}`);
      assert(r.docW <= r.vw, `page wider than the screen: ${r.docW} > ${r.vw}`);
      await k.evaluate(() => window.__keyboard(false));
      await k.waitForTimeout(200);
      assert(!(await k.evaluate(() => document.documentElement.dataset.keyboard)), "keyboard flag stuck");
      await k.close();
    });
    await check(`${label}: ⋯ → 다시 로드 reopens the agent and keeps the conversation`, async () => {
      await p.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await p.waitForSelector(".msg.assistant", { timeout: 15_000 });
      const before = await p.locator(".msg.assistant").count();
      await p.locator(".agent-page button[aria-label='더 보기'], .agent-page button[aria-haspopup='menu'][title*='더']").first().click();
      await p.locator("[role='menuitem']:text-is('다시 로드')").click();
      await p.waitForTimeout(3000);
      assert(!(await p.locator(".agent-menu-error").count()), `error: ${await p.locator(".agent-menu-error").innerText().catch(() => "")}`);
      await p.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await p.waitForSelector(".msg.assistant", { timeout: 15_000 });
      assert((await p.locator(".msg.assistant").count()) >= before, "conversation lost");
    });
    await check(`${label}: favorites row expands with the last reply`, async () => {
      await p.goto(B + "/#/favorites");
      await p.locator(".fav-expand").first().click();
      await p.waitForSelector(".fav-detail .fav-reply");
      await p.waitForTimeout(1200);
      assert((await p.locator(".fav-detail .fav-reply").innerText()).trim().length > 0, "no reply shown");
    });
    assert(!p.errors.length, `page errors: ${p.errors.join(" | ")}`);
  }
  await p.close();
}

await browser.close();

// iPhone in WebKit, the engine Safari uses. Skipped where WebKit cannot start (missing system libraries:
// `npx playwright install-deps webkit`). Chromium's iPhone emulation missed the zoom and height bugs.
let wk = null;
try { wk = await webkit.launch(); } catch (e) { console.log(`  (WebKit not available: iPhone checks skipped: ${String(e.message).split("\n")[0]})`); }
if (wk) {
  console.log("iPhone (WebKit)");
  for (const [name, dev] of [["iPhone 15 Pro", devices["iPhone 15 Pro"]], ["iPhone SE", devices["iPhone SE"]]]) {
    const { defaultBrowserType, ...d } = dev;
    for (const scale of [1, 0.9, 1.1]) {
      const ctx = await wk.newContext({ storageState,  ...d, locale: "ko-KR" });
      const v = await ctx.newPage();
      const errs = [];
      v.on("pageerror", (e) => errs.push(e.message));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.evaluate((s) => { const k = "agent-hub:prefs"; const p = JSON.parse(localStorage.getItem(k) || "{}"); p.scale = s; localStorage.setItem(k, JSON.stringify(p)); }, scale);
      await v.reload(); await v.waitForSelector(".app-shell");
      const routes = ["#/", "#/favorites", "#/notes", "#/usage", "#/settings", ...(agents.length ? [`#/agent/${agents[0].hostId}/${agents[0].agentId}`] : [])];
      await check(`${name} 글자 ${scale}: every page is one screen tall, no sideways scroll, fields ≥16px`, async () => {
        for (const r of routes) {
          await v.goto(B + "/" + r); await v.waitForTimeout(900);
          const m = await v.evaluate(() => {
            const z = parseFloat(document.documentElement.style.zoom) || 1;
            const shell = document.querySelector(".app-shell")?.getBoundingClientRect();
            const small = [...document.querySelectorAll("input:not([type=radio]):not([type=checkbox]):not([type=range]),textarea,select")]
              .filter((e) => e.offsetParent && parseFloat(getComputedStyle(e).fontSize) * z < 15.5).length;
            return { z, vh: innerHeight, shellBottom: shell ? Math.round(shell.bottom) : null, pageScroll: document.scrollingElement.scrollHeight > innerHeight + 2 && getComputedStyle(document.documentElement).overflow !== "hidden" ? document.scrollingElement.scrollHeight : 0, hscroll: document.documentElement.scrollWidth > innerWidth + 1, small };
          });
          // Rects are on screen (zoom applied), as on a real iPhone: the app must end at the screen's bottom edge.
          assert(m.shellBottom !== null && Math.abs(m.shellBottom - m.vh) <= 2, `${r}: app ends at ${m.shellBottom}px of ${m.vh}px (zoom ${m.z})`);
          assert(!m.hscroll, `${r}: scrolls sideways`);
          assert(m.small === 0, `${r}: ${m.small} fields under 16px (iOS zooms into them)`);
        }
        assert(!errs.length, `page errors: ${errs.join(" | ")}`);
      });
      if (agents.length && scale === 1) await check(`${name}: a long question keeps 답하기 and the message box on screen`, async () => {
        const qc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const q = await qc.newPage();
        await q.addInitScript(injectQuestion, { q: LONG_QUESTION, id: agents[0].agentId });
        await q.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await q.waitForSelector(".permission.question", { timeout: 15_000 }); await q.waitForTimeout(400);
        const m = await questionFit(q);
        assert(m && m.btn && m.btn <= m.vh && m.composer && m.composer <= m.vh + 1, JSON.stringify(m));
        await qc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: a question push link opens the question with the first choice focused`, async () => {
        const qc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const q = await qc.newPage();
        await q.addInitScript(injectQuestion, { q: LONG_QUESTION, id: agents[0].agentId });
        await q.goto(B + `/#/?open=${agents[0].hostId}/${agents[0].agentId}&ask=${LONG_QUESTION.id}`);
        await q.waitForSelector(".permission.question.asked", { timeout: 15_000 });
        const f = await q.evaluate(() => ({ hash: location.hash, focused: document.activeElement?.classList.contains("question-option") ?? false, top: Math.round(document.querySelector(".permission.question").getBoundingClientRect().top), vh: innerHeight }));
        assert(f.hash.startsWith("#/agent/") && f.focused && f.top >= 0 && f.top < f.vh, JSON.stringify(f));
        await qc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: the message box is on screen and above an open keyboard`, async () => {
        await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".composer textarea"); await v.waitForTimeout(500);
        const vh = await v.evaluate(() => innerHeight);
        const before = await v.locator(".composer").boundingBox();
        assert(before && before.y + before.height <= vh + 1 && before.y > vh * 0.5, `composer at ${JSON.stringify(before)} of ${vh}`);
        const kb = await v.evaluate(async () => {
          Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => innerHeight - 300 });
          visualViewport.dispatchEvent(new Event("resize")); await new Promise((r) => setTimeout(r, 120));
          const c = document.querySelector(".composer").getBoundingClientRect();
          return { on: document.documentElement.dataset.keyboard ?? null, bottom: Math.round(c.bottom), visible: Math.round(visualViewport.height) };
        });
        assert(kb.on === "1" && Math.abs(kb.bottom - kb.visible) <= 2, `keyboard: ${JSON.stringify(kb)}`);
        if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/webkit-${name.replace(/\s/g, "-")}-keyboard.png` });
      });
      if (process.env.E2E_SHOTS && agents.length) {
        await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForTimeout(1200);
        await v.screenshot({ path: `${process.env.E2E_SHOTS}/webkit-${name.replace(/\s/g, "-")}-${scale}.png` });
      }
      await ctx.close();
    }
  }
  await wk.close();
}
// Last, because setting the account signs out the session every check above shares.
{
  const b1 = await chromium.launch({ executablePath: exe });
  await check("설정 → 계정 sets 아이디·비밀번호; then the login page asks for them, and the token still works", async () => {
    const v = await b1.newPage({ storageState, viewport: { width: 1280, height: 900 } });
    await v.goto(B + "/#/settings"); await v.waitForSelector(".account-panel");
    const form = v.locator(".account-panel");
    await form.locator("input[autocomplete=username]").fill("e2e-admin");
    await form.locator("input[autocomplete=new-password]").nth(0).fill("long enough secret");
    await form.locator("input[autocomplete=new-password]").nth(1).fill("long enough secret");
    await form.locator("button", { hasText: "정하기" }).click();
    await v.waitForSelector(".account-panel .ok-text");
    await v.reload(); await v.waitForSelector(".app-shell", { timeout: 10_000 }); // this browser stays signed in
    await v.close();
    const fresh = await b1.newPage();
    await fresh.goto(B + "/"); await fresh.waitForSelector("input[autocomplete=username]");
    await fresh.fill("input[autocomplete=username]", "e2e-admin");
    await fresh.fill("input[autocomplete=current-password]", "wrong password!!");
    await fresh.keyboard.press("Enter"); await fresh.waitForTimeout(700);
    assert(/아이디 또는 비밀번호가 맞지 않습니다/.test(await fresh.locator("body").innerText()), "wrong password refused");
    await fresh.fill("input[autocomplete=current-password]", "long enough secret");
    await fresh.keyboard.press("Enter"); await fresh.waitForSelector(".app-shell", { timeout: 10_000 });
    await fresh.close();
    const old = await b1.newPage({ storageState });
    await old.goto(B + "/"); await old.waitForSelector("input[autocomplete=username]", { timeout: 10_000 });
    await old.locator(".login-switch").click();
    await old.fill("input[type=password]", token); await old.keyboard.press("Enter");
    await old.waitForSelector(".app-shell", { timeout: 10_000 });
    await old.close();
  });
  await check("패스키: add one in 설정 → 계정 (a virtual authenticator stands in for Face ID), then sign in with it", async () => {
    // Browsers refuse passkeys on an IP address: this check uses localhost.
    const L = B.replace("127.0.0.1", "localhost");
    const ctx = await b1.newContext({ viewport: { width: 1280, height: 900 } });
    const v = await ctx.newPage();
    const cdp = await ctx.newCDPSession(v);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await v.goto(L + "/"); await v.waitForSelector("input[autocomplete=username]");
    assert((await v.locator(".passkey-login").count()) === 0, "no passkey button before one exists");
    await v.fill("input[autocomplete=username]", "e2e-admin"); await v.fill("input[autocomplete=current-password]", "long enough secret");
    await v.keyboard.press("Enter"); await v.waitForSelector(".app-shell", { timeout: 10_000 });
    await v.goto(L + "/#/settings"); await v.waitForSelector(".passkeys");
    await v.locator(".passkeys button", { hasText: "패스키 추가" }).click();
    await v.waitForSelector(".passkey-list li, .passkeys .error", { timeout: 10_000 }).catch(() => {});
    const err = await v.locator(".passkeys .error").innerText().catch(() => "");
    assert(!err, `adding a passkey: ${err}`);
    await v.waitForSelector(".passkey-list li", { timeout: 5_000 });
    // Sign out, then back in with the passkey only.
    await ctx.clearCookies();
    await v.goto(L + "/"); await v.waitForSelector(".passkey-login", { timeout: 10_000 });
    await v.locator(".passkey-login").click();
    await v.waitForSelector(".app-shell", { timeout: 10_000 });
    const s = await v.evaluate(() => fetch("./api/session").then((r) => r.json()));
    assert(s.authenticated && s.passkeys, `session after passkey: ${JSON.stringify(s)}`);
    // A replayed answer is refused (the challenge is used once).
    const replay = await v.evaluate(async () => (await fetch("./api/passkeys/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response: { id: "x", rawId: "x", type: "public-key", response: { clientDataJSON: btoa(JSON.stringify({ challenge: "old" })), authenticatorData: "", signature: "" }, clientExtensionResults: {} } }) })).status);
    assert(replay === 401, `forged answer: ${replay}`);
    await ctx.close();
  });
  await b1.close();
}
console.log(`\n${passed} passed, ${failures.length} failed`);
for (const c of children) try { process.kill(-c.pid, "SIGTERM"); } catch {}
await sleep(1500);
cleanup();
process.exit(failures.length ? 1 : 0);
