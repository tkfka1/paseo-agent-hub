import { B, agents, assert, box, browser, check, injectSecondHost, storageState } from "./lib.mjs";

/** The widgets in the corner (usage, favorites, 확인) and where they sit. Runs once per window size (desktop, desktop dark, phone) on the shared page `p`. */
export default async function ({ p, w, h, label, dark }) {
  if (agents.length && w > 900 && !dark) await check(`${label}: the 즐겨찾기 widget names each agent's host, small, once there is more than one host`, async () => {
    const one = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    await one.goto(B + "/#/"); await one.waitForSelector(".dock.favorites .dock-row");
    assert((await one.locator(".dock.favorites .dock-host").count()) === 0, "one host: nothing to tell apart, nothing shown");
    await one.close();
    const two = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    await two.addInitScript(injectSecondHost);
    await two.goto(B + "/#/"); await two.waitForSelector(".dock.favorites .dock-row");
    const tags = await two.locator(".dock.favorites .dock-host").allInnerTexts();
    assert(tags.length >= 1 && tags.every((t) => t.trim().length > 0), `host names: ${JSON.stringify(tags)}`);
    const small = await two.locator(".dock.favorites .dock-host").first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    assert(small <= 11, `small: ${small}px`);
    // The favorites page names it too, also where the host column is gone (narrow window).
    await two.setViewportSize({ width: 1000, height: h });
    await two.goto(B + "/#/favorites"); await two.waitForSelector(".fav-row");
    assert(await two.locator(".fav-host-inline").first().isVisible(), "the host is shown after the title on a narrow page");
    await two.close();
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
      // Made narrow, or with a bigger 글자 크기: one title line, no sideways scrolling, the cells all shown.
      for (const [width, zoom] of [[290, 1], [220, 1], [170, 1], [240, 1.25]]) {
        const m = await v.evaluate(({ width, zoom }) => {
          const el = document.querySelector(".usage-widget");
          el.style.width = `${width}px`; el.style.flexBasis = `${width}px`; document.documentElement.style.zoom = String(zoom);
          const list = el.querySelector(".dock-list"), head = el.querySelector(".dock-head");
          const cells = [...el.querySelectorAll(".uwd-row .uwd-cell")].map((c) => c.getBoundingClientRect());
          const box = el.getBoundingClientRect();
          return { over: list.scrollWidth - list.clientWidth, head: head.getBoundingClientRect().height / zoom, outside: cells.filter((c) => c.right > box.right + 1 || c.left < box.left - 1).length };
        }, { width, zoom });
        assert(m.over <= 1 && m.head <= 36 && m.outside === 0, `${width}px ×${zoom}: ${JSON.stringify(m)}`);
        if (process.env.E2E_SHOTS) await v.locator(".usage-widget").screenshot({ path: `${process.env.E2E_SHOTS}/uwd-${width}-${zoom}.png` });
      }
      await v.evaluate(() => (document.documentElement.style.zoom = ""));
      await v.close();
    });
  }
  if (agents.length) {
    if (w >= 700) await check(`${label}: bottom-right widgets sit flush in the corner`, async () => {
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
  }
  if (agents.length) {
    if (w >= 700) await check(`${label}: a widget drags, 정렬 puts it back`, async () => {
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
  }
  if (agents.length && w > 900 && !dark) await check(`${label}: 위젯 모양: one box with tabs, or a column beside the list that covers nothing`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    const style = (s) => v.evaluate((s) => { const pr = JSON.parse(localStorage.getItem("agent-hub:prefs") || "{}"); pr.widgetStyle = s; localStorage.setItem("agent-hub:prefs", JSON.stringify(pr)); localStorage.removeItem("agent-hub:widget-rail"); localStorage.removeItem("agent-hub:widget-tabs"); }, s);
    await v.goto(B + "/#/"); await v.waitForSelector(".agent-card");
    // 탭 상자 하나: one box, no separate ones; a tab shows its list; tapping it again folds the box.
    await style("tabs"); await v.reload(); await v.waitForSelector(".dock.widget-tabs .wt-tabs button");
    assert(!(await v.locator(".dock.favorites, .dock.usage-widget, .dock.scratch-chip").count()), "the separate boxes are gone");
    await v.locator(".wt-tabs button", { hasText: "★" }).click();
    await v.waitForSelector(".widget-tabs .wt-body .dock-row.reorder-row");
    await v.locator(".wt-tabs button", { hasText: "메모" }).click();
    await v.waitForSelector(".widget-tabs .pd-memo textarea");
    await v.locator(".wt-tabs button", { hasText: "메모" }).click();
    assert(!(await v.locator(".widget-tabs .wt-body").count()), "the open tab again folds the box");
    // 오른쪽 칸: beside the list, not over it; hidden and back from the header.
    await style("rail"); await v.reload(); await v.waitForSelector(".widget-rail .wr-section");
    const r = await v.evaluate(() => ({ body: document.querySelector(".hk-main__body").getBoundingClientRect().right, rail: document.querySelector(".widget-rail").getBoundingClientRect().left, sections: document.querySelectorAll(".widget-rail .wr-section").length }));
    assert(r.body <= r.rail + 1 && r.sections >= 3, `the column covers the list: ${JSON.stringify(r)}`);
    await v.locator(".widget-rail .wr-hide").click();
    assert(!(await v.locator(".widget-rail").count()), "the column did not hide");
    await v.locator(".hk-main__actions button", { hasText: "위젯" }).click();
    await v.waitForSelector(".widget-rail");
    // With a chat pane open the column has no room: the widgets show as the box with tabs.
    await v.locator(".agent-card").first().click();
    await v.waitForSelector(".pane .composer");
    assert(!(await v.locator(".widget-rail").count()) && (await v.locator(".dock.widget-tabs").count()), "with a chat open the column became the box with tabs");
    await style("float");
    await v.close();
  });
  if (agents.length && w < 700) await check(`${label}: on a phone the widgets are a bar at the bottom, and each opens in a sheet`, async () => {
    await p.goto(B + "/#/");
    await p.waitForSelector(".agent-card");
    await p.waitForSelector(".phone-dock");
    assert(!(await p.locator(".dock-area").count()), "no floating widgets on a phone");
    const bar = await box(p, ".phone-dock");
    assert(bar.y + bar.height <= h && bar.y + bar.height >= h - 30, `bar at the bottom: ${JSON.stringify(bar)}`);
    // The list can scroll its end above the bar.
    const gap = await p.evaluate(() => {
      const body = document.querySelector(".hk-main__body");
      body.scrollTop = 1e7;
      const cards = [...document.querySelectorAll(".agent-card")].map((e) => e.getBoundingClientRect().bottom);
      return { last: Math.max(...cards), bar: document.querySelector(".phone-dock").getBoundingClientRect().top };
    });
    assert(gap.last <= gap.bar, `the last card is under the bar: ${JSON.stringify(gap)}`);
    await p.locator(".phone-dock > button").first().click();
    await p.waitForSelector(".pd-sheet .dock-row");
    const sheet = await p.locator(".pd-sheet").evaluate((el) => ({ w: el.getBoundingClientRect().width, bg: getComputedStyle(el).backgroundColor }));
    assert(Math.abs(sheet.w - w) <= 1 && !/rgba\(.*,\s*0?\.\d+\)/.test(sheet.bg), `full width and not see-through: ${JSON.stringify(sheet)}`);
    const rowH = await p.locator(".pd-sheet .dock-row").first().evaluate((el) => el.getBoundingClientRect().height);
    assert(rowH >= 44, `rows sized for a finger: ${rowH}`);
    if (process.env.E2E_SHOTS) await p.screenshot({ path: `${process.env.E2E_SHOTS}/phone-dock-${label.replace(/\s/g, "-")}.png` });
    // Tabs switch inside the sheet.
    await p.locator(".pd-tabs button", { hasText: "메모" }).click();
    await p.waitForSelector(".pd-memo textarea");
    await p.locator(".pd-tabs button", { hasText: "확인·실행" }).click();
    assert(!(await p.locator(".pd-memo").count()), "tab did not switch");
    // A tap outside closes it.
    await p.mouse.click(w / 2, 20);
    await p.waitForTimeout(200);
    assert(!(await p.locator(".pd-sheet").count()), "a tap outside did not close the sheet");
    // Opening an agent from it goes to the agent and closes it.
    await p.locator(".phone-dock > button").first().click();
    await p.locator(".pd-sheet .dock-row").first().click();
    await p.waitForURL(/#\/agent\//, { timeout: 10_000 });
    await p.waitForTimeout(400);
    assert(!(await p.locator(".pd-sheet").count()), "the sheet stayed open over the agent");
    await p.goto(B + "/#/");
  });
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
}
