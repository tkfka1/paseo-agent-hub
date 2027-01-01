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
      let wrong = 0;
      const manageCalls = [];
      await v.route("**/api/hosts/h_x/mcodex/manage", (r) => {
        manageCalls.push(1);
        r.fulfill({ json: { job: { id: "jm", hostId: "h_x", tool: "mcodex", kind: "login", status: "running", output: "", message: null, startedAt: new Date().toISOString(), finishedAt: null, login: { mode: "terminal", url: null, code: null, waiting: false, signedIn: false, terminalId: null, hint: "계정을 고르고 삭제", label: "mCodex 계정 관리" } } } });
      });
      const pauseCalls = [];
      let deleted2 = false;
      const deleteCalls = [];
      await v.route("**/api/hosts/h_x/mcodex/delete", (r) => {
        deleteCalls.push(JSON.parse(r.request().postData() || "{}"));
        deleted2 = true;
        r.fulfill({ json: { ok: true, deleted: 2, left: 1 } });
      });
      const accounts = () => [
        { number: 1, label: "Account 1 (am***@***.com)", email: "am***@***.com", plan: "Plus", enabled: true, current: false, needsLogin: !loggedIn, reason: loggedIn ? null : "token-invalid — re-login needed", paused: false },
        ...(deleted2 ? [] : [{ number: 2, label: "Account 2 (li***@***.cc)", email: "li***@***.cc", plan: "Plus", enabled: true, current: true, needsLogin: false, reason: null, paused: paused2 }]),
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
        if (wrong === 1) {
          wrong = 2;
          job = { id: "jw", hostId: "h_x", tool: "mcodex", kind: "login", status: "failed", output: "Code: ABCD-1234\nRe-authentication failed: The authenticated Codex identity does not match the account requested for re-authentication.", message: "로그인하지 못했습니다: Re-authentication failed: The authenticated Codex identity does not match the account requested for re-authentication.", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), login: { mode: "device", url: null, code: null, waiting: false, signedIn: false, terminalId: null, hint: null, label: "mCodex" } };
          return r.fulfill({ json: { job } });
        }
        job = { id: "jl", hostId: "h_x", tool: "mcodex", kind: "login", status: "running", output: "Device auth login\n", message: null, startedAt: new Date().toISOString(), finishedAt: null, login: { mode: "device", url: null, code: null, waiting: false, signedIn: false, terminalId: null, hint: null, label: "mCodex" } };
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
      await v.waitForSelector(".login-panel");
      await v.locator(".login-cancel").click();
      await v.waitForSelector(".mcodex-accounts :text('로그인을 취소했습니다.')", { timeout: 10_000 });
      assert(!(await v.locator(".login-panel a.primary, .login-code").count()), "the link and code are gone after cancelling");
      // Signed in as another OpenAI account than the one asked for: it says so, and offers another account or the menu to delete one.
      wrong = 1;
      await v.locator('.mcodex-account[data-account="1"] button', { hasText: "다시 로그인" }).click();
      await v.waitForSelector(".mcodex-accounts :text('같은 OpenAI 계정으로만')");
      assert((await v.locator(".mcodex-accounts").innerText()).includes("다른 계정으로 추가"), "offers another account");
      assert(!(await v.locator(".mcodex-accounts button", { hasText: "관리" }).count()), "no terminal menu to open for this");
      assert(manageCalls.length === 0, "the terminal menu is not opened");
      await v.locator('.mcodex-account[data-account="1"] button', { hasText: "다시 로그인" }).click();
      await v.waitForSelector(".login-panel");
      assert(asked?.account === 1, `asked for ${JSON.stringify(asked)}`);
      // The host prints the link and the code: the page shows them.
      job = { ...job, output: "Device auth login\nOpen: https://auth.openai.com/codex/device\nCode: ABCD-1234\nThis code expires in 15m.\n", login: { ...job.login, url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } };
      await v.waitForSelector(".login-code b:text('ABCD-1234')", { timeout: 10_000 });
      assert((await v.locator(".login-panel a.primary").getAttribute("href")) === "https://auth.openai.com/codex/device", "the link");
      assert(await v.locator('.mcodex-account[data-account="2"] button', { hasText: "다시 로그인" }).isDisabled(), "one login at a time");
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/mcodex-login-${label.replace(/\s/g, "-")}.png` });
      // Signed in on the other device: the job ends, the accounts are read again.
      loggedIn = true;
      job = { ...job, status: "succeeded", message: "Account 1에 다시 로그인했습니다.", finishedAt: new Date().toISOString() };
      await v.waitForSelector(".mcodex-accounts .ok-text:text('Account 1에 다시 로그인했습니다.')", { timeout: 10_000 });
      await v.waitForFunction(() => /정상/.test(document.querySelector('.mcodex-account[data-account="1"]')?.textContent || ""), null, { timeout: 10_000 });
      assert(!(await v.locator(".login-panel a.primary, .login-code").count()), "the link and code are gone after the login");
      // Deleting an account: asks first (naming it), does nothing on 취소, and the list loses it.
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "삭제" }).click();
      assert(/Account 2[\s\S]*되돌릴 수 없습니다/.test(await v.locator('.mcodex-account[data-account="2"]').innerText()), "names the account and says it cannot be undone");
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "취소" }).click();
      assert(deleteCalls.length === 0, "nothing is deleted before the question is answered");
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "삭제" }).click();
      await v.locator('.mcodex-account[data-account="2"] button', { hasText: "지우기" }).click();
      await v.waitForSelector('.mcodex-account[data-account="2"]', { state: "detached", timeout: 10_000 });
      assert(JSON.stringify(deleteCalls) === JSON.stringify([{ account: 2, email: "li***@***.cc" }]), `asked: ${JSON.stringify(deleteCalls)}`);
      await v.close();
    });
    if (!dark) await check(`${label}: AI 도구 → 허브 브라우저: the tabs agents opened, a live view, clicks land where tapped`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const jpeg = Buffer.from((await v.evaluate(() => { const c = document.createElement("canvas"); c.width = 1280; c.height = 800; const x = c.getContext("2d"); x.fillStyle = "#e8f0ff"; x.fillRect(0, 0, 1280, 800); x.fillStyle = "#123"; x.font = "64px sans-serif"; x.fillText("Example Domain", 80, 160); return c.toDataURL("image/jpeg", 0.8); })).split(",")[1], "base64");
      const id = "1f7615f0-d301-4b05-930b-12bf0851bba4";
      let tabs = [{ browserId: id, hostId: "h_a", hostLabel: "집", agentId: "a1", agentTitle: "조사 에이전트", workspaceId: "w", url: "https://example.com/", title: "Example Domain", openedAt: new Date().toISOString(), usedAt: new Date().toISOString() }];
      const inputs = []; let views = 0; let closed = false;
      await v.route("**/api/tools", (r) => r.fulfill({ json: { checkedAt: new Date().toISOString(), hosts: [{ hostId: "h_a", label: "집", online: true, running: 0, error: null, paseo: null, tools: [] }] } }));
      await v.route("**/api/tool-jobs", (r) => r.fulfill({ json: { jobs: [] } }));
      await v.route("**/api/tools/fleet", (r) => r.fulfill({ json: { run: null } }));
      await v.route("**/api/hosts/h_a/plugins", (r) => r.fulfill({ json: { unsupported: false, plugins: [] } }));
      await v.route("**/api/browser-host", (r) => r.fulfill({ json: { enabled: true, problem: null, tabs: tabs.length, hosts: 3, allowPrivate: false, mode: "remote" } }));
      await v.route("**/api/browser/tabs", (r) => r.fulfill({ json: { tabs } }));
      await v.route(`**/api/browser/tabs/${id}/view*`, (r) => { views++; return r.fulfill({ body: jpeg, contentType: "image/jpeg", headers: { "x-view-width": "1280", "x-view-height": "800" } }); });
      await v.route(`**/api/browser/tabs/${id}/input`, (r) => { inputs.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true } }); });
      await v.route(`**/api/browser/tabs/${id}`, (r) => { closed = r.request().method() === "DELETE"; tabs = []; return r.fulfill({ json: { closed: true } }); });
      await v.goto(B + "/#/tools/browser"); await v.waitForSelector(".browser-tab");
      assert(/별도 브라우저 서버/.test(await v.locator(".browser-host > summary").innerText()), "says it is a separate server");
      assert(/조사 에이전트/.test(await v.locator(".browser-tab").innerText()), "the tab says which agent opened it");
      await v.locator(".browser-tab").click();
      await v.waitForFunction(() => document.querySelector(".browser-shot")?.naturalWidth === 1280);
      const wait = async (pred) => { for (let i = 0; i < 30 && !pred(); i++) await v.waitForTimeout(100); };
      const real = () => inputs.filter((i) => i.kind !== "resize");
      // The page is laid out at the size of the area it is shown in.
      await wait(() => inputs.some((i) => i.kind === "resize"));
      const screenBox = await v.locator(".browser-screen").boundingBox();
      const rz = inputs.find((i) => i.kind === "resize");
      assert(rz && Math.abs(rz.width - Math.max(320, Math.round(screenBox.width))) <= 2 && rz.height >= 240, `viewport follows the screen: ${JSON.stringify(rz)} ${JSON.stringify(screenBox)}`);
      assert(screenBox.height >= Math.min(h * 0.5, 400), `the page area is big enough to use: ${screenBox.height}`);
      const box = await v.locator(".browser-shot").boundingBox();
      assert(box.width <= w, `picture fits the screen: ${box.width}`);
      // A picture of another size (from before a resize, or another window's) keeps its shape.
      assert((await v.locator(".browser-shot").evaluate((e) => getComputedStyle(e).objectFit)) === "contain", "picture keeps its shape");
      const k = Math.min(box.width / 1280, box.height / 800);
      await v.locator(".browser-shot").click({ position: { x: (box.width - 1280 * k) / 2 + 640 * k, y: 200 * k } });
      await wait(() => real().length >= 1);
      const c = real().find((i) => i.kind === "click");
      assert(c && Math.abs(c.x - 640) <= 6 && Math.abs(c.y - 200) <= 6, `click mapped to page pixels: ${JSON.stringify(c)}`);
      // Typing goes straight to the page once the screen is pressed.
      await v.keyboard.type("ab");
      await v.keyboard.press("Enter");
      await wait(() => real().length >= 3);
      assert(JSON.stringify(real().slice(1, 3)) === JSON.stringify([{ kind: "type", text: "ab" }, { kind: "key", key: "Enter" }]), `typed on the page: ${JSON.stringify(real())}`);
      await v.locator(".browser-view input[aria-label='입력할 글자']").fill("안녕");
      await v.locator(".browser-view input[aria-label='입력할 글자']").press("Enter");
      await v.locator(".browser-view input[aria-label='주소']").fill("news.ycombinator.com");
      await v.locator(".browser-view input[aria-label='주소']").press("Enter");
      await wait(() => real().length >= 5);
      assert(JSON.stringify(real().slice(3)) === JSON.stringify([{ kind: "type", text: "안녕" }, { kind: "navigate", url: "news.ycombinator.com" }]), JSON.stringify(real()));
      await v.waitForTimeout(1600);
      assert(views >= 2, `the picture refreshes: ${views}`);
      const overflow = await v.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert(!overflow, "no sideways scroll");
      // 크게: the browser fills the window, and the page is laid out at that size.
      const before = inputs.filter((i) => i.kind === "resize").length;
      await v.locator(".browser-view button[aria-label='화면 가득']").click();
      await v.waitForSelector(".browser-view.big");
      assert(await v.evaluate(() => document.querySelector(".browser-view.big")?.parentElement === document.body), "full screen is drawn over the whole page");
      await wait(() => inputs.filter((i) => i.kind === "resize").length > before);
      const bigBox = await v.locator(".browser-screen").boundingBox();
      assert(bigBox.width >= w - 20 && bigBox.height >= h * 0.7, `fills the window: ${JSON.stringify(bigBox)}`);
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/browser-big-${w}.png` });
      await v.locator(".browser-view button[aria-label='작게']").click();
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/browser-${w}.png` });
      await v.locator(".browser-view button[aria-label='탭 닫기']").click();
      await v.waitForSelector(".browser-view", { state: "detached" });
      assert(closed, "closed the tab");
      await v.close();
    });
    if (!dark) await check(`${label}: AI 도구: the hub browser line and the Paseo plugins of a host (on/off, reload, log)`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const view = { checkedAt: new Date().toISOString(), hosts: [{ hostId: "h_a", label: "집", online: true, running: 0, error: null, paseo: null, tools: [] }] };
      let plugins = [{ id: "zai-usage-source", name: "z.ai 사용량", description: "z.ai 사용량을 보여 줍니다", enabled: true, status: "running", source: "git", error: null }, { id: "broken", name: null, description: null, enabled: true, status: "failed", source: null, error: "시작하지 못했습니다" }];
      const posts = [];
      await v.route("**/api/tools", (r) => r.fulfill({ json: view }));
      await v.route("**/api/tool-jobs", (r) => r.fulfill({ json: { jobs: [] } }));
      await v.route("**/api/tools/fleet", (r) => r.fulfill({ json: { run: null } }));
      await v.route("**/api/browser-host", (r) => r.fulfill({ json: { enabled: true, problem: null, tabs: 2, hosts: 1, allowPrivate: false } }));
      await v.route("**/api/hosts/h_a/plugins/*/*", (r) => {
        posts.push(new URL(r.request().url()).pathname.split("/").slice(-2).join("/"));
        const [, action] = posts.at(-1).split("/");
        plugins = plugins.map((p) => (p.id === "zai-usage-source" && action !== "reload" ? { ...p, enabled: action === "enable", status: action === "enable" ? "running" : "disabled" } : p));
        r.fulfill({ json: { unsupported: false, plugins } });
      });
      await v.route("**/api/hosts/h_a/plugins/*/logs", (r) => r.fulfill({ json: { logs: [{ at: "2026-12-30T01:02:03.000Z", stream: "stdout", message: "Plugin ready" }] } }));
      await v.route("**/api/hosts/h_a/plugins", (r) => r.fulfill({ json: { unsupported: false, plugins } }));
      await v.goto(B + "/#/tools"); await v.waitForSelector(".browser-host");
      const line = await v.locator(".browser-host").innerText();
      assert(/켜짐/.test(line) && /열린 탭 2개/.test(line), `hub browser line: ${line}`);
      await v.locator(".plugins-panel > summary").click();
      await v.waitForSelector("[data-plugin='zai-usage-source']");
      assert((await v.locator(".plugin-row").count()) === 2, "both plugins listed");
      assert(/시작하지 못했습니다/.test(await v.locator("[data-plugin='broken']").innerText()), "a failed plugin shows why");
      await v.locator("[data-plugin='zai-usage-source'] button", { hasText: "끄기" }).click();
      await v.locator("[data-plugin='zai-usage-source'] button", { hasText: "켜기" }).waitFor();
      assert(posts.at(-1) === "zai-usage-source/disable", `posted ${posts.at(-1)}`);
      assert(/꺼짐/.test(await v.locator("[data-plugin='zai-usage-source']").innerText()), "shows off");
      await v.locator("[data-plugin='zai-usage-source'] button", { hasText: "로그" }).click();
      await v.waitForSelector(".plugin-log");
      assert(/Plugin ready/.test(await v.locator(".plugin-log").innerText()), "log shown");
      const overflow = await v.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert(!overflow, "no sideways scroll");
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/plugins-${w}.png` });
      await v.close();
    });
    if (!dark) await check(`${label}: AI 도구: update of every host at once, with the table of what each host did, and the history`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const row = (id, label, over = {}) => ({ id, label, installed: true, version: "1.0.0", latest: "2.0.0", update: "available", updateVia: "daemon", canInstall: false, canLogin: false, note: null, installLine: null, updateLine: null, docs: null, job: null, ...over });
      const host = (hostId, label, over = {}) => ({ hostId, label, online: true, running: 0, error: null, paseo: { version: "0.20.2", latest: "0.22.4", behind: true }, tools: [row("claude", "Claude Code"), row("codex", "Codex", { update: "current" })], ...over });
      const view = { checkedAt: new Date().toISOString(), hosts: [host("h_a", "집"), host("h_b", "회사", { running: 2 })] };
      let run = null, started = null;
      const step = (kind, tool, label, status, message = null) => ({ kind, tool, label, change: "1 → 2", status, message });
      await v.route("**/api/tools", (r) => r.fulfill({ json: view }));
      await v.route("**/api/tools/check", (r) => r.fulfill({ json: view }));
      await v.route("**/api/tool-jobs", (r) => r.fulfill({ json: { jobs: [] } }));
      await v.route("**/api/tools/fleet", (r) => r.fulfill({ json: { run } }));
      await v.route("**/api/tools/update-all", (r) => {
        started = JSON.parse(r.request().postData() || "{}");
        run = { id: "f1", startedAt: new Date().toISOString(), finishedAt: null, status: "running", hosts: [
          { hostId: "h_a", label: "집", status: "running", steps: [step("paseo", null, "Paseo", "done", "v0.22.4로 올렸습니다"), step("tool", "claude", "Claude Code", "running")] },
          { hostId: "h_b", label: "회사", status: "waiting", steps: [step("paseo", null, "Paseo", "skipped", "실행 중인 에이전트 2개가 멈추므로 건너뜁니다"), step("tool", "claude", "Claude Code", "waiting")] },
        ] };
        setTimeout(() => {
          run = { ...run, status: "done", finishedAt: new Date().toISOString(), hosts: [
            { hostId: "h_a", label: "집", status: "done", steps: [step("paseo", null, "Paseo", "done", "v0.22.4로 올렸습니다"), step("tool", "claude", "Claude Code", "done", "업데이트했습니다.")] },
            { hostId: "h_b", label: "회사", status: "failed", steps: [step("paseo", null, "Paseo", "skipped", "실행 중인 에이전트 2개가 멈추므로 건너뜁니다"), step("tool", "claude", "Claude Code", "failed", "업데이트하지 못했습니다 (종료 코드 243)")] },
          ] };
        }, 3500);
        r.fulfill({ json: { run } });
      });
      await v.route("**/api/audit*", (r) => r.fulfill({ json: { entries: [
        { id: "a2", at: new Date().toISOString(), action: "tool.update.result", detail: { hostId: "h_b", tool: "claude", status: "failed", message: "업데이트하지 못했습니다 (종료 코드 243)" } },
        { id: "a1", at: new Date(Date.now() - 3600_000).toISOString(), action: "host.update-daemon.result", detail: { hostId: "h_a", status: "succeeded", from: "0.20.2", to: "0.22.4" } },
      ] } }));
      // The models each host lists: the first has Opus 5.6, the second lacks it (an old Paseo and an old tool).
      const catalog = (ids) => [{ provider: "claude", label: "Claude Code", defaultModeId: null, modes: [], models: ids.map((id) => ({ id, label: id === "opus-5-6" ? "Opus 5.6" : "Opus 5.5", isDefault: false, thinkingOptions: [] })) }];
      await v.route("**/api/hosts/h_a/providers", (r) => r.fulfill({ json: catalog(["opus-5-6", "opus-5-5"]) }));
      await v.route("**/api/hosts/h_b/providers", (r) => r.fulfill({ json: catalog(["opus-5-5"]) }));
      view.hosts[0].paseo = { version: "0.22.4", latest: "0.23.0", behind: true };
      view.hosts[0].tools = [row("claude", "Claude Code", { version: "2.1.357" })];
      view.hosts[1].paseo = { version: "0.20.2", latest: "0.23.0", behind: true };
      view.hosts[1].tools = [row("claude", "Claude Code", { version: "2.1.337" })];
      await v.goto(B + "/#/tools");
      await v.waitForSelector('[data-hint="claude"]');
      const hint = await v.locator('[data-hint="claude"]').innerText();
      assert(/Opus 5\.6/.test(hint) && /Paseo가 v0\.22\.4 이상/.test(hint) && /Claude Code가 2\.1\.357 이상/.test(hint), `says why: ${hint}`);
      assert((await v.locator('[data-hint="claude"] button').count()) === 2, "with the two updates it asks for");
      assert(!(await v.locator(".tools-host", { hasText: "집" }).locator('[data-hint="claude"]').count()), "the host that has it has no hint");
      await v.waitForSelector(".fleet button:text('모든 호스트 한 번에 업데이트')");
      await v.locator(".fleet button", { hasText: "모든 호스트 한 번에 업데이트" }).click();
      const ask = await v.locator(".fleet-ask").innerText();
      assert(/호스트 2곳/.test(ask) && /회사 2개/.test(ask), `the question names what it will do and the busy host: ${ask}`);
      assert(started === null, "nothing starts before the question is answered");
      await v.locator(".fleet-ask button", { hasText: "실행" }).click();
      await v.waitForSelector(".fleet-run[data-fleet='running']");
      assert(JSON.stringify(started) === "{}", `busy hosts keep their Paseo unless asked: ${JSON.stringify(started)}`);
      assert(/건너뜀/.test(await v.locator('[data-host-status="waiting"], [data-host-status="running"]').last().innerText()), "the busy host's Paseo is shown as skipped, with why");
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/fleet-${label.replace(/\s/g, "-")}.png` });
      await v.waitForSelector(".fleet-run[data-fleet='done']", { timeout: 15_000 });
      const table = await v.locator(".fleet-table").innerText();
      assert(/집[\s\S]*완료[\s\S]*회사[\s\S]*실패[\s\S]*종료 코드 243/.test(table), `the table says how each host ended: ${table}`);
      // The history lists what ended, with names.
      await v.locator(".tool-history button").click();
      await v.waitForSelector(".tool-history li");
      const hist = await v.locator(".tool-history").innerText();
      assert(/회사 · Claude Code 업데이트[\s\S]*실패/.test(hist) && /집 · Paseo 업데이트[\s\S]*0\.20\.2 → 0\.22\.4/.test(hist), `history: ${hist}`);
      await v.close();
    });
    if (!dark) await check(`${label}: AI 도구: signing a tool in from the page (link, pasted code, already signed in)`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const row = (id, label, over = {}) => ({ id, label, installed: true, version: "1.0.0", latest: "1.0.0", update: "current", updateVia: "npm", canInstall: false, canLogin: true, note: null, installLine: null, updateLine: null, docs: null, job: null, ...over });
      const view = { checkedAt: new Date().toISOString(), hosts: [{ hostId: "h_x", label: "서버1", online: true, paseo: null, error: null, tools: [row("claude", "Claude Code"), row("kiro", "Kiro"), row("grok", "Grok"), row("muse", "Muse", { canLogin: false })] }] };
      const login = (tool, over = {}) => ({ mode: "paste", url: "https://claude.ai/oauth/authorize?x=1", code: null, waiting: true, signedIn: false, terminalId: null, hint: null, label: tool, ...over });
      let job = null;
      const asked = [];
      const typed = [];
      await v.route("**/api/tools", (r) => r.fulfill({ json: { ...view, hosts: [{ ...view.hosts[0], tools: view.hosts[0].tools.map((t) => (job && job.tool === t.id ? { ...t, job } : t)) }] } }));
      await v.route("**/api/tools/check", (r) => r.fulfill({ json: view }));
      await v.route("**/api/tool-jobs", (r) => r.fulfill({ json: { jobs: job ? [job] : [] } }));
      await v.route("**/api/hosts/h_x/logins/*", (r) => {
        const tool = r.request().url().split("/").pop();
        const body = JSON.parse(r.request().postData() || "{}");
        asked.push(`${tool}${body.relogin ? ":relogin" : ""}`);
        job = tool === "grok"
          ? { id: "j" + asked.length, hostId: "h_x", tool, kind: "login", status: "failed", output: "Waiting for authorization...\nLogin failed: access_denied", message: "로그인하지 못했습니다: access_denied", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), login: login("Grok", { mode: "device" }) }
          : tool === "kiro" && !body.relogin
          ? { id: "j" + asked.length, hostId: "h_x", tool, kind: "login", status: "failed", output: "error: Already logged in", message: "로그인하지 못했습니다 (종료 코드 1). 아래 출력을 보세요.", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), login: login("Kiro", { mode: "terminal", url: null, waiting: false, signedIn: true }) }
          : { id: "j" + asked.length, hostId: "h_x", tool, kind: "login", status: "running", output: "", message: null, startedAt: new Date().toISOString(), finishedAt: null, login: login(tool === "kiro" ? "Kiro" : "Claude Code") };
        r.fulfill({ json: { job } });
      });
      await v.route("**/api/tool-jobs/*/input", (r) => {
        typed.push(JSON.parse(r.request().postData() || "{}").text);
        job = { ...job, status: "succeeded", message: "Claude Code에 로그인했습니다.", finishedAt: new Date().toISOString() };
        r.fulfill({ json: { ok: true } });
      });
      await v.goto(B + "/#/tools");
      await v.waitForSelector('[data-tool="claude"]');
      assert(!(await v.locator('[data-tool="muse"] button', { hasText: "로그인" }).count()), "no sign-in button for a tool the hub cannot sign in");
      // Claude: the link to open, a box for the code the page shows, sent to the host.
      await v.locator('[data-tool="claude"] button', { hasText: "로그인" }).click();
      await v.waitForSelector('[data-login="claude"] a.primary');
      assert((await v.locator('[data-login="claude"] a.primary').getAttribute("href")) === "https://claude.ai/oauth/authorize?x=1", "the link");
      await v.locator('[data-login="claude"] input').fill("abc#def");
      await v.locator('[data-login="claude"] button', { hasText: "보내기" }).click();
      await v.waitForSelector('[data-login="claude"] :text("Claude Code에 로그인했습니다.")', { timeout: 10_000 });
      assert(JSON.stringify(typed) === '["abc#def"]' && asked[0] === "claude", `asked ${asked}, typed ${typed}`);
      if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/login-claude-${label.replace(/\s/g, "-")}.png` });
      // A login that fails says why, and shows what the host printed (the message used to point to an output nobody showed).
      await v.locator('[data-tool="grok"] button', { hasText: "로그인" }).click();
      await v.waitForSelector('[data-login="grok"] pre');
      const failed = await v.locator('[data-login="grok"]').innerText();
      assert(/access_denied/.test(failed) && /Login failed/.test(failed), `the reason and the output are shown: ${failed}`);
      // Kiro refuses while signed in: the page says so and offers to sign out first (asking before it does).
      await v.locator('[data-tool="kiro"] button', { hasText: "로그인" }).click();
      await v.waitForSelector('[data-login="kiro"] button:text("로그아웃하고 다시 로그인")');
      assert(/이미 로그인돼 있습니다/.test(await v.locator('[data-login="kiro"]').innerText()), "says it is signed in already");
      await v.locator('[data-login="kiro"] button', { hasText: "로그아웃하고 다시 로그인" }).click();
      assert(/로그아웃한 뒤 다시 로그인합니다/.test(await v.locator('[data-tool="kiro"]').innerText()), "asks before signing out");
      assert(asked.join() === "claude,grok,kiro", "nothing is signed out before the question is answered");
      await v.locator('[data-tool="kiro"] button', { hasText: "실행" }).click();
      await v.waitForFunction(() => /kiro:relogin/.test(String(window.__asked ?? "")) || true);
      await v.waitForTimeout(400);
      assert(asked.join() === "claude,grok,kiro,kiro:relogin", `asked: ${asked}`);
      await v.close();
    });
    if (w > 900 && !dark) await check(`${label}: AI 도구 lists each host's tools, asks before installing, follows the job to its end and then shows the tool as installed`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const host = { hostId: "h_x", label: "서버1", online: true, paseo: { version: "0.20.2", latest: "0.21.5", behind: true }, error: null };
      // Paseo's own update is a job: the hub follows the host while it restarts, until it is back with the new version.
      let paseoAsked = 0;
      let paseoJob = null;
      await v.route("**/api/hosts/h_x/paseo/update", (r) => {
        paseoAsked++;
        paseoJob = { id: "jp", hostId: "h_x", tool: "paseo", kind: "update", status: "running", output: "", message: null, startedAt: new Date().toISOString(), finishedAt: null };
        setTimeout(() => {
          host.paseo = { version: "0.21.5", latest: "0.21.5", behind: false };
          paseoJob = { ...paseoJob, status: "succeeded", message: "Paseo를 v0.21.5로 올렸습니다.", finishedAt: new Date().toISOString() };
        }, 3500);
        r.fulfill({ json: { job: paseoJob } });
      });
      const row = (id, label, over = {}) => ({ id, label, installed: true, version: "1.0.0", latest: "1.0.0", update: "current", updateVia: "daemon", canInstall: false, canLogin: false, installLine: `npm install -g ${id}`, updateLine: "호스트의 업데이트 기능으로", docs: null, job: null, ...over });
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
        if (paseoJob && asked.length >= 1 && /paseo/.test(String(paseoJob.tool)) && paseoAsked) return r.fulfill({ json: { jobs: [paseoJob, job({ tool: "codex", kind: "update", status: "succeeded", message: "업데이트했습니다." })] } });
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
      assert(paseoAsked === 1 && !(await v.locator(".tools-error").count()), `asked once, and no error shown (asked ${paseoAsked})`);
      await v.close();
    });
    if (agents.length && w > 900 && !dark) await check(`${label}: AI 도구 on the real hub: the hosts' tools, and what cannot be done is refused`, async () => {
      const get = async (path) => (await fetch(B + path, { headers: { authorization: `Bearer ${token}` } })).json();
      const view = await get("/api/tools");
      const host = view.hosts.find((x) => x.hostId === agents[0].hostId);
      assert(host?.online && host.paseo?.version && host.tools.length > 0, JSON.stringify(view).slice(0, 300));
      const kiro = host.tools.find((t) => t.id === "kiro");
      assert(kiro?.installed && !kiro.canInstall && kiro.updateVia === "native", "Kiro is shown: the hub cannot install it, and it updates itself");
      assert(host.tools.every((t) => t.label && typeof t.installed === "boolean"), "every row has a name and a state");
      const mcodex = host.tools.find((t) => t.id === "mcodex");
      assert(mcodex?.label === "mCodex" && mcodex.updateVia === (mcodex.installed ? "npm" : null), "mCodex is listed, and is updated with npm, not with the host's Codex updater");
      const post = (path) => fetch(B + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
      const base = `/api/hosts/${agents[0].hostId}/tools`;
      const noInstall = await post(`${base}/kiro/install`);
      assert(noInstall.status === 400 || noInstall.status === 409, `kiro install: ${noInstall.status}`);
      // (Kiro and Grok update themselves now: not asked here, it would update the machine the tests run on.)
      assert([400, 404, 409].includes((await post(`${base}/muse/update`)).status), "what the hub has no command for is refused");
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
