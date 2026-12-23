import { readFileSync } from "node:fs";
import { join } from "node:path";
import { B, agents, api, assert, browser, check, root, sleep, storageState, token } from "./lib.mjs";

/** Every page opens; wiki, 자동화, patch notes, hosts, providers, 테마 색. Runs once per window size (desktop, desktop dark, phone) on the shared page `p`. */
export default async function ({ p, w, h, label, dark }) {
  await check(`${label}: every page opens without errors`, async () => {
    for (const route of ["#/", "#/favorites", "#/notes", "#/ideas", "#/wiki", "#/usage", "#/hosts", "#/tools", "#/settings", "#/new"]) {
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
    if (!dark) await check(`${label}: patch notes show the hub and Paseo tabs`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      await v.route("**/api/patchnotes/paseo", (r) => r.fulfill({ json: { latest: "9.9.9", releases: [{ tag: "v9.9.9", version: "9.9.9", date: "2026-12-08T00:00:00Z", body: "### Fixed\n- Something got fixed", url: "https://example.com/r" }], fetchedAt: null, stale: false, error: null } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + "/#/patchnotes"); await v.waitForSelector(".note-release");
      const src = readFileSync(join(root, "web/patchnotes.ts"), "utf8");
      const newest = src.match(/version: "([^"]+)"/)[1], [y, m, d] = src.match(/date: "(\d{4})-(\d{2})-(\d{2})"/).slice(1).map(Number);
      const first = await v.locator(".note-release summary").first().innerText();
      // Like the Paseo tab: version, the day (2026. 12. 15.), a GitHub release link.
      assert(first.includes(`v${newest}`) && first.includes(`${y}. ${m}. ${d}.`), `hub notes first: ${first}`);
      const link = await v.locator(".note-release summary a.note-link").first().getAttribute("href");
      assert(link.endsWith(`/releases/tag/v${newest}`), link);
      await v.getByRole("tab", { name: "Paseo" }).click();
      await v.waitForSelector("text=Something got fixed");
      assert((await v.locator(".note-release summary").first().innerText()).includes("v9.9.9"), "paseo release title");
      await v.close();
    });
  }
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
    if (!dark) await check(`${label}: AI 도구: mCodex's accounts, and signing one in again shows the link and code from the host`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const row = { id: "mcodex", label: "mCodex", installed: true, version: "2.28.0", latest: "2.28.0", update: "current", updateVia: "npm", canInstall: false, note: null, installLine: "npm install -g codex-multi-auth", updateLine: "npm install -g codex-multi-auth@latest", docs: null, job: null };
      const view = { checkedAt: new Date().toISOString(), hosts: [{ hostId: "h_x", label: "서버1", online: true, paseo: null, error: null, tools: [row] }] };
      let job = null;
      let loggedIn = false;
      let paused2 = false;
      const pauseCalls = [];
      const accounts = () => [
        { number: 1, label: "Account 1 (am***@***.com)", plan: "Plus", enabled: true, current: false, needsLogin: !loggedIn, reason: loggedIn ? null : "token-invalid — re-login needed", paused: false },
        { number: 2, label: "Account 2 (li***@***.cc)", plan: "Plus", enabled: true, current: true, needsLogin: false, reason: null, paused: paused2 },
      ];
      await v.route("**/api/hosts/h_x/mcodex/pause", (r) => {
        const b = JSON.parse(r.request().postData() || "{}");
        pauseCalls.push(b);
        if (b.account === 2) paused2 = b.paused;
        r.fulfill({ json: { ok: true } });
      });
      await v.route("**/api/tool-jobs/jl/cancel", (r) => {
        job = { ...job, status: "failed", message: "로그인을 취소했습니다.", finishedAt: new Date().toISOString() };
        r.fulfill({ json: { job } });
      });
      let asked = null;
      await v.route("**/api/tools", (r) => r.fulfill({ json: view }));
      await v.route("**/api/tools/check", (r) => r.fulfill({ json: view }));
      await v.route("**/api/hosts/h_x/mcodex/accounts", (r) => r.fulfill({ json: { accounts: accounts() } }));
      await v.route("**/api/hosts/h_x/mcodex/login", (r) => {
        asked = JSON.parse(r.request().postData() || "{}");
        job = { id: "jl", hostId: "h_x", tool: "mcodex", kind: "login", status: "running", output: "Device auth login\n", message: null, startedAt: new Date().toISOString(), finishedAt: null };
        r.fulfill({ json: { job } });
      });
      await v.route("**/api/tool-jobs", (r) => r.fulfill({ json: { jobs: job ? [job] : [] } }));
      // The usage page's "다시 로그인" link opens the accounts right away.
      await v.goto(B + "/#/tools/mcodex");
      await v.waitForSelector(".mcodex-account");
      const first = await v.locator('.mcodex-account[data-account="1"]').innerText();
      assert(/Account 1/.test(first) && /로그인 필요/.test(first), first);
      assert(/정상/.test(await v.locator('.mcodex-account[data-account="2"]').innerText()), "account 2 is fine");
      // Turning an account off (no login) and on again.
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "끄기" }).click();
      await v.waitForSelector('.mcodex-account[data-account="2"]:has-text("꺼 둠")');
      assert(JSON.stringify(pauseCalls) === JSON.stringify([{ account: 2, paused: true }]), `asked: ${JSON.stringify(pauseCalls)}`);
      assert(!(await v.locator('.mcodex-account[data-account="2"] button', { hasText: "다시 로그인" }).count()), "an account that is off has nothing to sign in");
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "켜기" }).click();
      await v.waitForSelector('.mcodex-account[data-account="2"]:has-text("정상")');
      // A login nobody will finish can be cancelled, and frees the host.
      await v.locator('.mcodex-account[data-account="1"] button', { hasText: "다시 로그인" }).click();
      await v.waitForSelector(".mcodex-login");
      await v.locator(".mcodex-cancel").click();
      await v.waitForSelector(".mcodex-accounts :text('로그인을 취소했습니다.')", { timeout: 10_000 });
      assert(!(await v.locator(".mcodex-login").count()), "the link and code are gone after cancelling");
      await v.locator('.mcodex-account[data-account="1"] button', { hasText: "다시 로그인" }).click();
      await v.waitForSelector(".mcodex-login");
      assert(asked?.account === 1, `asked for ${JSON.stringify(asked)}`);
      // The host prints the link and the code: the page shows them.
      job = { ...job, output: "Device auth login\nOpen: https://auth.openai.com/codex/device\nCode: ABCD-1234\nThis code expires in 15m.\n" };
      await v.waitForSelector(".mcodex-code b:text('ABCD-1234')", { timeout: 10_000 });
      assert((await v.locator(".mcodex-login a").getAttribute("href")) === "https://auth.openai.com/codex/device", "the link");
      assert(await v.locator('.mcodex-account[data-account="2"] button', { hasText: "다시 로그인" }).isDisabled(), "one login at a time");
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/mcodex-login-${label.replace(/\s/g, "-")}.png` });
      // Signed in on the other device: the job ends, the accounts are read again.
      loggedIn = true;
      job = { ...job, status: "succeeded", message: "Account 1에 다시 로그인했습니다.", finishedAt: new Date().toISOString() };
      await v.waitForSelector(".mcodex-accounts .ok-text:text('Account 1에 다시 로그인했습니다.')", { timeout: 10_000 });
      await v.waitForFunction(() => /정상/.test(document.querySelector('.mcodex-account[data-account="1"]')?.textContent || ""), null, { timeout: 10_000 });
      assert(!(await v.locator(".mcodex-login").count()), "the link and code are gone after the login");
      await v.close();
    });
    if (w > 900 && !dark) await check(`${label}: AI 도구 lists each host's tools, asks before installing, follows the job to its end and then shows the tool as installed`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const host = { hostId: "h_x", label: "서버1", online: true, paseo: { version: "0.20.2", latest: "0.21.5", behind: true }, error: null };
      // Paseo's own update: the host drops its line while it restarts, then comes back with the new version.
      let paseoAsked = 0;
      await v.route("**/api/hosts/h_x/maintain", async (r) => {
        paseoAsked++;
        await new Promise((res) => setTimeout(res, 1500));
        host.paseo = { version: "0.21.5", latest: "0.21.5", behind: false };
        r.fulfill({ status: 502, json: { error: "Server disconnected", code: "DaemonConnectionError", detail: null } });
      });
      const row = (id, label, over = {}) => ({ id, label, installed: true, version: "1.0.0", latest: "1.0.0", update: "current", updateVia: "daemon", canInstall: false, installLine: `npm install -g ${id}`, updateLine: "호스트의 업데이트 기능으로", docs: null, job: null, ...over });
      let piInstalled = false, codexUpdated = false;
      const asked = [];
      let polls = 0;
      const job = (over) => ({ id: "j1", hostId: "h_x", tool: "pi", kind: "install", status: "running", output: "", message: null, startedAt: new Date().toISOString(), finishedAt: null, ...over });
      const viewNow = () => ({ checkedAt: new Date().toISOString(), hosts: [{ ...host, tools: [
        row("claude", "Claude Code", { version: "2.1.348", latest: "2.1.348" }),
        row("codex", "Codex", codexUpdated ? { version: "0.178.0", latest: "0.178.0" } : { version: "0.174.0", latest: "0.178.0", update: "available" }),
        piInstalled ? row("pi", "Pi", { version: "0.73.1", latest: "0.73.1", updateVia: "daemon" }) : row("pi", "Pi", { installed: false, version: null, latest: null, update: "unknown", updateVia: null, canInstall: true, installLine: "npm install -g @mariozechner/pi-coding-agent" }),
        row("kiro", "Kiro", { version: null, latest: null, update: "unknown", updateVia: null, installLine: null, updateLine: null }),
        row("mcodex", "mCodex", { installed: false, version: null, latest: null, update: "unknown", updateVia: null, canInstall: false, note: "Codex가 먼저 있어야 합니다" }),
      ] }] });
      await v.route("**/api/tools", (r) => r.fulfill({ json: viewNow() }));
      await v.route("**/api/tools/check", (r) => r.fulfill({ json: viewNow() }));
      let busyOnce = false;
      await v.route("**/api/hosts/*/tools/*/*", async (r) => {
        const [, , , , , tool, kind] = new URL(r.request().url()).pathname.split("/");
        if (busyOnce) return (busyOnce = false), r.fulfill({ status: 409, json: { error: "이 호스트에서 pi 설치가 진행 중입니다. 끝난 뒤에 해 주세요.", code: "tool_busy", detail: null } });
        asked.push(`${kind}:${tool}`);
        return r.fulfill({ json: { job: job({ tool, kind }) } });
      });
      await v.route("**/api/tool-jobs", (r) => {
        polls++;
        const tool = asked.at(-1)?.split(":")[1] ?? "pi", kind = asked.at(-1)?.split(":")[0] ?? "install";
        if (polls < 2) return r.fulfill({ json: { jobs: [job({ tool, kind, output: "$ npm install -g pkg\nadded 1 package" })] } });
        piInstalled = piInstalled || tool === "pi"; codexUpdated = codexUpdated || tool === "codex";
        return r.fulfill({ json: { jobs: [job({ tool, kind, status: "succeeded", message: kind === "install" ? "설치했습니다." : "업데이트했습니다.", output: "$ npm install -g pkg\nadded 1 package", finishedAt: new Date().toISOString() })] } });
      });
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      // The menu: AI 도구 sits right above 패치노트.
      const nav = await v.locator("nav .hk-nav__item").allInnerTexts();
      const at = nav.findIndex((t) => t.includes("AI 도구"));
      assert(at >= 0 && nav[at + 1].includes("패치노트"), `nav: ${nav.join(" | ")}`);
      await v.locator("nav .hk-nav__item", { hasText: "AI 도구" }).click();
      await v.waitForSelector(".tool-row-wrap");
      const text = await v.locator(".tools-host").innerText();
      assert(/서버1/.test(text) && /Paseo[\s\S]*v0\.20\.2[\s\S]*v0\.21\.5/.test(text) && /Codex[\s\S]*v0\.174\.0[\s\S]*v0\.178\.0/.test(text) && /설치 안 됨/.test(text) && /mCodex[\s\S]*Codex가 먼저 있어야 합니다/.test(text), text);
      // Asked first, with the line that would run; cancelling runs nothing.
      await v.locator('[data-tool="pi"] button', { hasText: "설치" }).click();
      assert(/서버1에서 실행: npm install -g @mariozechner\/pi-coding-agent/.test(await v.locator('[data-tool="pi"]').innerText()), "the line is shown before it runs");
      await v.locator('[data-tool="pi"] button', { hasText: "취소" }).click();
      assert(asked.length === 0, "cancel runs nothing");
      await v.locator('[data-tool="pi"] button', { hasText: "설치" }).click();
      await v.locator('[data-tool="pi"] button', { hasText: "실행" }).click();
      await v.waitForSelector('[data-tool="pi"] .tool-doing');
      await v.waitForFunction(() => /added 1 package/.test(document.querySelector('[data-tool="pi"] .tool-output')?.textContent ?? ""), null, { timeout: 8000 });
      assert(/install:pi/.test(asked.join()), `asked: ${asked}`);
      // It ends: the row says installed (the hosts are read again), the log says how it went.
      await v.waitForFunction(() => /v0\.73\.1/.test(document.querySelector('[data-tool="pi"]')?.textContent ?? ""), null, { timeout: 12_000 });
      assert((await v.locator('[data-tool="pi"] button', { hasText: "설치" }).count()) === 0, "no install button once it is installed");
      assert(/설치했습니다/.test(await v.locator('[data-tool="pi"]').innerText()), "the result is shown");
      // An update, and the reason when the host is busy.
      polls = 0;
      busyOnce = true;
      await v.locator('[data-tool="codex"] button', { hasText: "업데이트" }).click();
      await v.locator('[data-tool="codex"] button', { hasText: "실행" }).click();
      await v.waitForSelector(".tools-error");
      assert(/진행 중입니다/.test(await v.locator(".tools-error").innerText()), "the reason is shown when the host is busy");
      await v.locator('[data-tool="codex"] button', { hasText: "업데이트" }).click();
      assert(/호스트의 업데이트 기능으로 업데이트합니다/.test(await v.locator('[data-tool="codex"]').innerText()), "says how it is updated");
      await v.locator('[data-tool="codex"] button', { hasText: "실행" }).click();
      await v.waitForFunction(() => /v0\.178\.0/.test(document.querySelector('[data-tool="codex"]')?.textContent ?? "") && !/→/.test(document.querySelector('[data-tool="codex"]')?.textContent ?? ""), null, { timeout: 12_000 });
      assert(/update:codex/.test(asked.join()), `asked: ${asked}`);
      // Paseo: a press shows that it is updating (no second press), follows the host back, and says what version it is.
      await v.locator(".tool-row", { hasText: "Paseo" }).locator("button", { hasText: "업데이트" }).click();
      await v.locator(".tool-row", { hasText: "Paseo" }).locator("button", { hasText: "실행" }).click();
      await v.waitForSelector(".tool-row:has-text(\"Paseo\") .tool-doing", { timeout: 5000 });
      assert((await v.locator(".tool-row", { hasText: "Paseo" }).locator("button").count()) === 0, "no button to press again while it updates");
      await v.waitForSelector(".tools-host [role=status]:has-text(\"v0.21.5로 올렸습니다\")", { timeout: 20_000 });
      assert(paseoAsked === 1 && !(await v.locator(".tools-error").count()), `asked once, and the dropped line is not an error (asked ${paseoAsked})`);
      await v.close();
    });
    if (agents.length && w > 900 && !dark) await check(`${label}: AI 도구 on the real hub: the hosts' tools, and what cannot be done is refused`, async () => {
      const get = async (path) => (await fetch(B + path, { headers: { authorization: `Bearer ${token}` } })).json();
      const view = await get("/api/tools");
      const host = view.hosts.find((x) => x.hostId === agents[0].hostId);
      assert(host?.online && host.paseo?.version && host.tools.length > 0, JSON.stringify(view).slice(0, 300));
      const kiro = host.tools.find((t) => t.id === "kiro");
      assert(kiro?.installed && !kiro.canInstall && kiro.updateVia === null, "Kiro is shown, and the hub cannot install or update it");
      assert(host.tools.every((t) => t.label && typeof t.installed === "boolean"), "every row has a name and a state");
      const mcodex = host.tools.find((t) => t.id === "mcodex");
      assert(mcodex?.label === "mCodex" && mcodex.updateVia === (mcodex.installed ? "npm" : null), "mCodex is listed, and is updated with npm, not with the host's Codex updater");
      const post = (path) => fetch(B + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      const base = `/api/hosts/${agents[0].hostId}/tools`;
      const noInstall = await post(`${base}/kiro/install`);
      assert(noInstall.status === 400 || noInstall.status === 409, `kiro install: ${noInstall.status}`);
      assert((await post(`${base}/kiro/update`)).status === 400, "kiro update is not something the hub can do");
      assert((await post(`${base}/not-a-tool/update`)).status === 404, "an unknown tool");
      assert((await post(`/api/hosts/h_nope/tools/codex/update`)).status === 409, "a host that is not connected");
      assert((await fetch(B + "/api/tools")).status === 401, "signed in only");
    });
  }
  if (agents.length) {
    await check(`${label}: hosts page shows the link's response time`, async () => {
      for (let i = 0; i < 20 && !(await api("GET", "/api/state")).hosts[0]?.health?.latencyMs; i++) await sleep(500);
      await p.goto(B + "/#/hosts");
      await p.waitForSelector(".host-health");
      const t = await p.locator(".host-health").first().innerText();
      assert(/응답 \d+ms/.test(t) && /연결/.test(t), `health line: ${t}`);
      if (process.env.E2E_SHOTS) await p.locator(".host-card").first().screenshot({ path: `${process.env.E2E_SHOTS}/host-${label.replace(/\s/g, "-")}.png` });
    });
  }
  if (agents.length) {
    await check(`${label}: 프로바이더 새로고침 lists the models again`, async () => {
      await p.goto(B + "/#/hosts");
      await p.locator(".host-card button:text-is('프로바이더 새로고침')").first().click();
      await p.waitForSelector(".host-providers", { timeout: 60_000 });
      const t = await p.locator(".host-providers").first().innerText();
      assert(/Kiro[^·]* \d+/.test(t), `after refresh: ${t}`);
    });
  }
}
