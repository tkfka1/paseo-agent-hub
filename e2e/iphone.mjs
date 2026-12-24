import { devices, webkit } from "playwright-core";
import { B, LONG_QUESTION, agents, assert, check, injectGroups, injectQuestion, questionFit, storageState } from "./lib.mjs";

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
      // WebKit reports a request cut off by moving to the next page as "… due to access control checks";
      // that is the test navigating, not the app failing.
      v.on("pageerror", (e) => /due to access control checks/.test(e.message) || errs.push(e.message));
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
      if (agents.length && scale === 1) await check(`${name}: the terminal takes the chat's place, and the terminal button switches back without stopping it`, async () => {
        const tc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const t = await tc.newPage();
        // Keep the page's sockets reachable, to drop the terminal's connection like a phone does.
        await t.addInitScript(() => {
          const Real = window.WebSocket;
          window.__hubSockets = [];
          window.WebSocket = class extends Real {
            constructor(...a) {
              super(...a);
              window.__hubSockets.push(this);
            }
          };
        });
        await t.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
        await t.waitForSelector(".msg.assistant", { timeout: 15_000 });
        // The terminal opens from the ⋯ sheet; while it is open its button stays in the title row.
        await t.locator(".agent-more-phone").click();
        await t.locator(".side-action", { hasText: "터미널" }).click();
        await t.waitForSelector(".terminal-panel");
        const btn = t.locator(".agent-head button[aria-label='터미널']");
        const shown = (sel) => t.locator(sel).first().evaluate((el) => el.getBoundingClientRect().height > 0).catch(() => false);
        const full = await t.evaluate(() => ({ panel: document.querySelector(".terminal-panel")?.getBoundingClientRect().height ?? 0, vh: innerHeight }));
        assert((await shown(".terminal-panel")) && !(await shown(".timeline")) && !(await shown(".composer")), "chat and message box hidden while the terminal is open");
        assert(full.panel > full.vh * 0.5, `terminal fills the screen: ${JSON.stringify(full)}`);
        if (process.env.E2E_SHOTS) await t.screenshot({ path: `${process.env.E2E_SHOTS}/term-phone-${name.replace(/\s/g, "-")}.png` });
        assert((await btn.getAttribute("aria-pressed")) === "true");
        // 복사 on a phone: the terminal's text as plain text the phone can select.
        if (!(await t.locator(".terminal-tabs .chip.active").count())) await t.locator(".terminal-tabs >> text=+ 새 터미널").click();
        await t.waitForSelector(".xterm", { timeout: 10_000 });
        await t.locator(".terminal-panel .xterm-helper-textarea").focus().catch(() => {});
        await t.keyboard.type("echo hub-copy-check\n");
        await t.waitForTimeout(1200);
        // Leaving the app: the connection dies while the page is in the background (no retry then);
        // back in the app it connects again by itself and the host redraws what was on screen.
        const live = () => t.waitForFunction(() => !document.querySelector(".terminal-keys .muted"), null, { timeout: 15_000 });
        await live();
        await t.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
          document.dispatchEvent(new Event("visibilitychange"));
          window.__hubSockets.filter((w) => w.url.includes("/stream")).forEach((w) => w.close());
        });
        await t.waitForSelector(".terminal-keys .muted:text('다시 연결하는 중…')");
        await t.waitForTimeout(1500);
        assert(/다시 연결하는 중/.test(await t.locator(".terminal-keys").innerText()), "no retrying while the app is in the background");
        await t.evaluate(() => {
          Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await live();
        await t.waitForTimeout(800);
        await t.locator(".terminal-panel .xterm-helper-textarea").focus().catch(() => {});
        await t.keyboard.type("echo after-return\n");
        await t.waitForTimeout(1200);
        await t.locator(".terminal-actions button", { hasText: "복사" }).click();
        await t.waitForSelector(".terminal-text pre");
        const tv = await t.locator(".terminal-text pre").evaluate((el) => ({ text: el.textContent, sel: getComputedStyle(el).webkitUserSelect || getComputedStyle(el).userSelect, h: el.getBoundingClientRect().height }));
        assert(/hub-copy-check/.test(tv.text) && /after-return\n/.test(tv.text) && tv.sel === "text" && tv.h > 100, JSON.stringify({ ...tv, text: tv.text.slice(-120) }));
        if (process.env.E2E_SHOTS) await t.screenshot({ path: `${process.env.E2E_SHOTS}/term-text-${name.replace(/\s/g, "-")}.png` });
        await t.locator(".terminal-text button", { hasText: "닫기" }).click();
        assert(!(await t.locator(".terminal-text").count()), "닫기 goes back to the terminal");
        await btn.click();
        await t.waitForTimeout(300);
        assert(!(await t.locator(".term-close-dialog").count()), "going back to the chat does not ask to stop the terminal");
        assert((await shown(".timeline")) && (await shown(".composer")) && !(await shown(".terminal-panel")), "back to the chat");
        assert((await t.locator(".terminal-panel").count()) === 1, "the terminal stays (hidden), not closed");
        await btn.click();
        assert(await shown(".terminal-panel"), "and comes back");
        await tc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: the header's buttons are in a ⋯ sheet from the right, and the title has its row to itself`, async () => {
        const sc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const s = await sc.newPage();
        await s.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
        await s.waitForSelector(".msg.assistant", { timeout: 15_000 });
        assert(!(await s.locator(".agent-head .pane-actions").count()), "no second row of buttons");
        const row = await s.evaluate(() => { const t = document.querySelector(".agent-head-main").getBoundingClientRect(), m = document.querySelector(".agent-more-phone").getBoundingClientRect(); return { sameRow: m.top < t.bottom, right: Math.round(innerWidth - m.right) }; });
        assert(row.sameRow && row.right <= 24, `⋯ at the end of the title row: ${JSON.stringify(row)}`);
        await s.locator(".agent-more-phone").click();
        await s.waitForSelector(".side-sheet");
        await s.waitForTimeout(400); // slides in
        const box = await s.locator(".side-sheet").boundingBox();
        assert(Math.abs(box.x + box.width - d.viewport.width) <= 1 && box.height >= d.viewport.height - 2, `from the right, full height: ${JSON.stringify(box)}`);
        const text = await s.locator(".side-sheet").innerText();
        for (const want of ["메모", "파일", "터미널", "즐겨찾기", "다시 로드", "에이전트 ID"]) assert(text.includes(want), `missing ${want}: ${text.slice(0, 200)}`);
        if (process.env.E2E_SHOTS) await s.screenshot({ path: `${process.env.E2E_SHOTS}/side-sheet-${name.replace(/\s/g, "-")}.png` });
        await s.mouse.click(20, d.viewport.height / 2);
        await s.waitForTimeout(250);
        assert(!(await s.locator(".side-sheet").count()), "a tap outside closes it");
        // A choice closes it and does the thing.
        await s.locator(".agent-more-phone").click();
        await s.locator(".side-action", { hasText: "파일" }).click();
        await s.waitForSelector(".files-panel");
        assert(!(await s.locator(".side-sheet").count()), "the sheet closed after 파일");
        await sc.close();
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
      if (agents.length && scale === 1) await check(`${name}: typing 한글 grows the message box without it collapsing in between, and it shrinks back when emptied`, async () => {
        await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".composer textarea"); await v.waitForTimeout(300);
        const ta = v.locator(".composer textarea");
        const start = await ta.evaluate((t) => Math.round(t.getBoundingClientRect().height));
        await ta.evaluate((t) => { window.__heights = []; new MutationObserver(() => window.__heights.push(t.style.height)).observe(t, { attributes: true, attributeFilter: ["style"] }); });
        await ta.focus();
        for (const line of ["안녕하세요 한글을 쓰고 있어요", "둘째 줄입니다", "셋째 줄", "넷째"]) { await v.keyboard.type(line, { delay: 5 }); await v.keyboard.press("Enter"); }
        const r = await ta.evaluate((t) => ({ heights: window.__heights, now: Math.round(t.getBoundingClientRect().height), scroll: t.scrollHeight > t.clientHeight + 1 }));
        const px = r.heights.map((x) => parseFloat(x));
        assert(!r.heights.includes("auto") && !r.heights.includes(""), `never reset in between: ${r.heights.join(",")}`);
        assert(px.every((x, i) => i === 0 || x >= px[i - 1]), `only grows while typing: ${r.heights.join(",")}`);
        assert(r.now > start + 40 && (!r.scroll || r.now >= 159), `grew to fit (scrolls only at the 160px cap): ${start} → ${r.now}`);
        await ta.fill(""); await v.waitForTimeout(100);
        const after = await ta.evaluate((t) => Math.round(t.getBoundingClientRect().height));
        assert(Math.abs(after - start) <= 1, `back to ${start}: ${after}`);
      });
      if (agents.length && scale === 1) await check(`${name}: groups scroll as one page: chips jump to a group, boxes fold, a few cards then "더 보기", nothing scrolls inside a box`, async () => {
        const gc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const g = await gc.newPage();
        await g.addInitScript(injectGroups);
        await g.goto(B + "/#/"); await g.waitForSelector(".group-chips .group-chip", { timeout: 15_000 }); await g.waitForTimeout(400);
        const inner = await g.evaluate(() => [...document.querySelectorAll(".board, .board *")].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 2).length);
        assert(inner === 0, `${inner} boxes scroll inside`);
        const box = g.locator('[data-box="g:e2e-g3"]');
        // 4 cards each: 3 show, the 4th behind "1개 더 보기".
        const shown = await box.locator(".agent-card").count();
        assert(shown === 3 && /1개 더 보기/.test(await box.locator(".more-cards").innerText()), `리서치 shows ${shown}`);
        await box.locator(".more-cards").click(); assert((await box.locator(".agent-card").count()) === 4, "더 보기 shows all");
        assert((await g.locator('[data-box="g:e2e-g2"] .agent-card').count()) === 3, "3 cards, also when one behind 더 보기 waits for you");
        await g.locator('[data-box="g:e2e-g1"] .fold-btn').click();
        assert((await g.locator('[data-box="g:e2e-g1"] .agent-card').count()) === 0, "folded");
        await g.reload(); await g.waitForSelector(".group-chips .group-chip");
        assert((await g.locator('[data-box="g:e2e-g1"] .agent-card').count()) === 0, "still folded after a reload");
        await g.locator(".group-chip", { hasText: "운영" }).click(); await g.waitForTimeout(700);
        const top = await g.evaluate(() => { const r = document.querySelector('[data-box="g:e2e-g1"]').getBoundingClientRect(); return { top: Math.round(r.top), cards: document.querySelectorAll('[data-box="g:e2e-g1"] .agent-card').length }; });
        assert(top.cards > 0 && top.top >= 0 && top.top < 200, `chip unfolds and scrolls to the group: ${JSON.stringify(top)}`);
        await g.evaluate(() => document.querySelector(".hk-main__body").scrollBy(0, 200)); await g.waitForTimeout(200);
        // The box that runs past the top of the scrolled area keeps its title row there.
        const head = await g.evaluate(() => { const main = document.querySelector(".hk-main__body").getBoundingClientRect(); const b = [...document.querySelectorAll(".board")].find((x) => { const r = x.getBoundingClientRect(); return r.top < main.top - 20 && r.bottom > main.top + 150; }); if (!b) return null; const h = b.querySelector(".board-head, .ws-card-head").getBoundingClientRect(); return Math.round(h.top - main.top); });
        assert(head !== null && Math.abs(head) <= 2, `the group's title row stays on top while scrolling: ${head}`);
        if (process.env.E2E_SHOTS) await g.screenshot({ path: `${process.env.E2E_SHOTS}/groups-${name.replace(/\s/g, "-")}.png` });
        await g.evaluate(() => localStorage.removeItem("agent-hub:folded-boxes"));
        await gc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: back from a chat (or another page) the list is where it was left, with 더 보기 still open`, async () => {
        const rc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const r = await rc.newPage();
        await r.addInitScript(injectGroups);
        await r.goto(B + "/#/"); await r.waitForSelector(".group-chips .group-chip", { timeout: 15_000 }); await r.waitForTimeout(400);
        const box = r.locator('[data-box="g:e2e-g3"]');
        await box.locator(".more-cards").click();
        await r.evaluate(() => document.querySelector('[data-box="g:e2e-g3"] .more-cards').scrollIntoView({ block: "end" }));
        await r.waitForTimeout(300);
        const before = await r.evaluate(() => Math.round(document.querySelector(".hk-main__body").scrollTop));
        assert(before > 300, `the page is scrolled: ${before}`);
        // Into a chat and back by the ← of the page, and into another page and back.
        await r.evaluate(({ h, a }) => (location.hash = `#/agent/${h}/${a}`), { h: agents[0].hostId, a: agents[0].agentId });
        await r.waitForSelector(".agent-page", { timeout: 15_000 }); await r.waitForTimeout(500);
        await r.evaluate(() => (location.hash = "#/settings")); await r.waitForTimeout(400);
        assert((await r.evaluate(() => document.querySelector(".hk-main__body").scrollTop)) < 5, "another page starts at its top");
        await r.evaluate(() => history.go(-2)); await r.waitForSelector(".group-chips .group-chip"); await r.waitForTimeout(1300);
        const after = await r.evaluate(() => ({ top: Math.round(document.querySelector(".hk-main__body").scrollTop), cards: document.querySelectorAll('[data-box="g:e2e-g3"] .agent-card').length }));
        assert(Math.abs(after.top - before) <= 3 && after.cards === 4, `before ${before}, after ${JSON.stringify(after)}`);
        // Typing in the search is kept too.
        await r.locator("input.search").fill("테스트"); await r.evaluate(() => (location.hash = "#/settings")); await r.waitForTimeout(300);
        await r.evaluate(() => history.back()); await r.waitForSelector("input.search");
        assert((await r.locator("input.search").inputValue()) === "테스트", "the search text is kept");
        await rc.close();
      });
      if (scale === 1) await check(`${name}: AI 도구 fits the screen, its buttons are easy to tap, and the install question reads in full`, async () => {
        const tc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const t = await tc.newPage();
        const row = (id, label, over = {}) => ({ id, label, installed: true, version: "1.0.0", latest: "1.0.0", update: "current", updateVia: "daemon", canInstall: false, canLogin: false, installLine: "npm install -g @mariozechner/pi-coding-agent", updateLine: null, docs: null, job: null, ...over });
        const view = { checkedAt: null, hosts: [{ hostId: "h_x", label: "서버1", online: true, error: null, paseo: { version: "0.20.2", latest: "0.21.5", behind: true }, tools: [row("claude", "Claude Code", { version: "2.1.336", latest: "2.1.348", update: "available" }), row("pi", "Pi", { installed: false, version: null, latest: null, update: "unknown", updateVia: null, canInstall: true }), row("kiro", "Kiro", { version: null, update: "unknown", updateVia: null })] }] };
        await t.route("**/api/tools", (r) => r.fulfill({ json: view }));
        await t.route("**/api/tools/check", (r) => r.fulfill({ json: view }));
        await t.goto(B + "/#/tools"); await t.waitForSelector(".tool-row-wrap");
        await t.locator('[data-tool="pi"] button', { hasText: "설치" }).click();
        const fit = await t.evaluate(() => {
          const btns = [...document.querySelectorAll(".tools-host .button")].map((b) => Math.round(b.getBoundingClientRect().height));
          const q = document.querySelector('[data-tool="pi"] .tool-confirm').getBoundingClientRect();
          return { hscroll: document.documentElement.scrollWidth > innerWidth + 1, minButton: Math.min(...btns), askRight: Math.round(innerWidth - q.right), askLeft: Math.round(q.left) };
        });
        assert(!fit.hscroll && fit.minButton >= 32 && fit.askRight >= 0 && fit.askLeft >= 0, JSON.stringify(fit));
        assert(/npm install -g @mariozechner\/pi-coding-agent/.test(await t.locator('[data-tool="pi"]').innerText()), "the whole line is readable");
        await tc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: tapping a message you sent opens a sheet that fits the screen`, async () => {
        const mc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const m = await mc.newPage();
        await m.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await m.waitForSelector(".msg.user .bubble.tappable");
        await m.locator(".msg.user .bubble.tappable").last().tap();
        await m.waitForSelector(".user-menu");
        const fit = await m.evaluate(() => { const r = document.querySelector(".user-menu").getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(innerWidth - r.right), bottom: Math.round(innerHeight - r.bottom), top: Math.round(r.top), hscroll: document.documentElement.scrollWidth > innerWidth + 1 }; });
        assert(fit.left >= 0 && fit.right >= 0 && fit.bottom >= 0 && fit.top >= 0 && !fit.hscroll, JSON.stringify(fit));
        await m.keyboard.press("Escape");
        assert((await m.locator(".user-menu").count()) === 0, "closes");
        await mc.close();
      });
      if (agents.length && scale === 1) await check(`${name}: the 📎 button takes any file (no filter), and the file shows on the message box`, async () => {
        const fc = await wk.newContext({ storageState, ...d, locale: "ko-KR" });
        const f = await fc.newPage();
        await f.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await f.waitForSelector(".composer textarea");
        const input = f.locator(".composer-attach input[type=file]");
        assert((await input.getAttribute("accept")) === null, "no accept: iPhone offers 사진 보관함, 사진 찍기 and 파일 선택");
        await input.setInputFiles({ name: "보고서 최종.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF\n") });
        await f.waitForSelector(".composer-file.done", { timeout: 20_000 });
        const fit = await f.evaluate(() => { const c = document.querySelector(".composer-file").getBoundingClientRect(); const box = document.querySelector(".composer").getBoundingClientRect(); return { inside: c.left >= box.left - 1 && c.right <= box.right + 1, h: Math.round(c.height), scroll: document.documentElement.scrollWidth > innerWidth + 1 }; });
        assert(fit.inside && fit.h >= 30 && !fit.scroll, JSON.stringify(fit));
        await fc.close();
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
