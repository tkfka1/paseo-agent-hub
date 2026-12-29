/**
 * Screen tests, shared setup: a throwaway hub and Paseo daemon on free ports, two quick Kiro agents
 * (when Kiro is installed), one signed-in session for every page, and the check() runner.
 * The checks themselves are in e2e/*.mjs by area; e2e/run.mjs runs them in order.
 */
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, existsSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import net, { createServer } from "node:net";
import { chromium } from "playwright-core";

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
  // E2E_ONLY=text runs only the checks whose name contains it, or one of several: "a|b" (for debugging; deploys run all).
  if (process.env.E2E_ONLY && !process.env.E2E_ONLY.split("|").some((t) => name.includes(t))) return;
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  ✖ ${name}\n      ${String(e.message).split("\n")[0]}${process.env.E2E_ONLY ? `\n      at ${(String(e.stack).match(/e2e\/[\w/.-]+\.mjs:\d+/g) ?? []).join(" ")}` : ""}`);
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
/** A second host in the page's live state (it is not connected to anything), so the page behaves as with two hosts. */
function injectSecondHost() {
  const Orig = window.WebSocket;
  const patch = (d) => { try { const m = JSON.parse(d); if (m.t === "state" && m.hosts && m.hosts.length === 1) m.hosts.push({ ...m.hosts[0], id: "h_second", label: "두번째-호스트" }); return JSON.stringify(m); } catch { return d; } };
  window.WebSocket = class extends Orig { set onmessage(fn) { super.onmessage = (ev) => fn({ data: patch(ev.data) }); } };
}
/** Lets the first agent be taken back to an earlier message (as a Claude agent can; Kiro cannot). */
function injectRewind({ id }) {
  const Orig = window.WebSocket;
  const fix = (a) => { if (a && a.id === id) a.rewind = { conversation: true, files: true, both: true }; };
  const patch = (data) => { try { const m = JSON.parse(data); if ((m.t === "state" || m.t === "agents") && m.agents) m.agents.forEach(fix); if (m.t === "agent") fix(m.agent); return JSON.stringify(m); } catch { return data; } };
  window.WebSocket = class extends Orig { set onmessage(fn) { super.onmessage = (ev) => fn({ data: patch(ev.data) }); } };
}
/** Many agents in a few groups (copies of the first real agent), for the phone group screen. */
function injectGroups() {
  const GROUPS = [{ id: "e2e-g1", name: "운영", color: "blue" }, { id: "e2e-g2", name: "허브 개발", color: "green" }, { id: "e2e-g3", name: "리서치", color: "purple" }];
  let made = [];
  const grow = (agents) => {
    if (!agents.length) return agents;
    // Newest first in each box; 작업 10 (the oldest of 허브 개발) waits for you.
    made = Array.from({ length: 12 }, (_, i) => ({ ...agents[0], id: `e2e-fake-${i}`, title: `작업 ${i}`, status: "idle", requiresAttention: i === 10, attentionReason: i === 10 ? "finished" : null, pendingPermissions: [], updatedAt: new Date(Date.now() - i * 60_000).toISOString(), lastActivityAt: new Date(Date.now() - i * 60_000).toISOString() }));
    return [...agents, ...made];
  };
  const boards = (b) => { const assign = { ...(b?.assign ?? {}) }; made.forEach((a, i) => (assign[`${a.hostId}:a:${a.id}`] = GROUPS[i % 3].id)); return { ...(b ?? {}), groups: GROUPS, assign }; };
  const Orig = window.WebSocket;
  const patch = (d) => { try { const m = JSON.parse(d); if ((m.t === "state" || m.t === "agents") && m.agents) m.agents = grow(m.agents); if (m.t === "state" || m.t === "boards") m.boards = boards(m.boards); return JSON.stringify(m); } catch { return d; } };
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
  // No content-type without a body: the hub refuses an empty JSON body.
  const r = await fetch(B + path, { method, headers: body ? H : { authorization: H.authorization }, body: body ? JSON.stringify(body) : undefined });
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
  // The user's own wrappers of a built-in provider (e.g. mcodex, which "extends" codex with its own accounts; not ACP agents such as Kiro) are
  // left out: their accounts belong to this machine, and one with expired logins takes ~35s to start,
  // which made 프로바이더 새로고침 here wait on it. The screens are tested with the built-in providers.
  const custom = cfg.agents?.providers;
  if (custom) for (const [id, def] of Object.entries(custom)) if (def && typeof def === "object" && "extends" in def && def.extends !== "acp") delete custom[id];
  writeFileSync(join(home, "config.json"), JSON.stringify(cfg));
  // (The user's old ~/.paseo/projects files are not copied: a Paseo that has already moved them into its
  // database crashes when a fresh home is given them again.)
  const daemon = spawn("paseo", ["daemon", "run", "--home", home], { cwd: tmpdir(), detached: true, stdio: "ignore", env: { ...process.env, PASEO_HOME: home, PASEO_LISTEN: `127.0.0.1:${dPort}`, PASEO_PASSWORD: "e2e-pw" } });
  children.push(daemon);
  // Wait until the daemon answers (a newer Paseo takes longer to start on a busy machine than a fixed pause).
  const started = Date.now();
  for (let i = 0; i < 60; i++) {
    const up = await new Promise((res) => {
      const s = net.connect({ host: "127.0.0.1", port: dPort, timeout: 800 }, () => (s.destroy(), res(true)));
      s.on("error", () => res(false));
      s.on("timeout", () => (s.destroy(), res(false)));
    });
    if (up) break;
    await sleep(1000);
  }
  if (process.env.E2E_DEBUG) console.log(`  (daemon answered after ${Date.now() - started} ms)`);
  await sleep(1500);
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

export { B, LONG_QUESTION, agents, api, assert, box, browser, check, children, cleanup, exe, injectGroups, injectQuestion, injectRewind, injectSecondHost, page, questionFit, root, sleep, storageState, token, work };
/** Checks passed so far, and the names of the failed ones. */
export const results = () => ({ passed, failures });
