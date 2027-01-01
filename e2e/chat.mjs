import { B, LONG_QUESTION, agents, api, assert, browser, check, injectQuestion, injectRewind, questionFit, sleep, storageState, token } from "./lib.mjs";

/** The conversation: questions, panes, the message box, subagents, terminals, voice, reload. Runs once per window size (desktop, desktop dark, phone) on the shared page `p`. */
export default async function ({ p, w, h, label, dark }) {
  if (agents.length && w > 900 && !dark) await check(`${label}: tapping a message you sent opens a menu: copy, send again, into the message box; Kiro cannot rewind`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    let sent = null;
    await v.route("**/agents/*/send", (r) => { sent = r.request().postDataJSON(); return r.fulfill({ json: { ok: true, queued: false } }); });
    await v.goto(B + "/"); await v.waitForSelector(".app-shell");
    await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".msg.user .bubble.tappable");
    const bubble = v.locator(".msg.user .bubble.tappable").last();
    const text = (await bubble.innerText()).trim();
    await bubble.click();
    await v.waitForSelector(".user-menu");
    const items = await v.locator(".user-menu button").allInnerTexts();
    assert(["복사", "다시 보내기", "입력칸에 넣기"].every((t) => items.some((i) => i.includes(t))), `menu: ${items.join(" | ")}`);
    assert(!items.some((i) => i.includes("되돌리기")), "an agent that cannot rewind is not offered it");
    // Esc and a click outside close it; the box gets the message after a draft that is already there.
    await v.keyboard.press("Escape");
    assert((await v.locator(".user-menu").count()) === 0, "Esc closes the menu");
    await v.locator(".composer textarea").fill("초안");
    await bubble.click(); await v.locator(".user-menu button", { hasText: "입력칸에 넣기" }).click();
    assert((await v.locator(".composer textarea").inputValue()) === `초안\n\n${text}`, `box: ${JSON.stringify(await v.locator(".composer textarea").inputValue())}`);
    assert((await v.locator(".user-menu").count()) === 0, "the menu closes after 입력칸에 넣기");
    await v.locator(".composer textarea").fill("");
    // Send again: the same words, as a new message.
    await bubble.click(); await v.locator(".user-menu button", { hasText: "다시 보내기" }).click();
    for (let i = 0; i < 30 && !sent; i++) await v.waitForTimeout(100);
    assert(sent?.text === text, `sent again: ${JSON.stringify(sent)?.slice(0, 120)}`);
    await v.waitForFunction(() => !document.querySelector(".user-menu"), null, { timeout: 4000 });
    // Selecting the words (to copy part of them) is not a tap.
    // (A real drag over the words ends in a click with the words still selected; a plain click would clear the selection first.)
    await bubble.evaluate((el) => { const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r); el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    assert((await v.locator(".user-menu").count()) === 0, "selected text does not open the menu");
    assert((await bubble.evaluate((el) => getComputedStyle(el).userSelect)) === "text", "the words of a message can be selected");
    // The hub refuses what the agent cannot do, and an agent that is not there.
    const post = (path, body) => fetch(B + path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const base = `/api/hosts/${agents[0].hostId}/agents`;
    const refused = await post(`${base}/${agents[0].agentId}/rewind`, { messageId: "m", mode: "conversation" });
    assert(refused.status === 400 && (await refused.json()).code === "rewind_unsupported", "Kiro cannot be rewound");
    assert((await post(`${base}/nope/rewind`, { messageId: "m", mode: "both" })).status === 404, "unknown agent");
    assert((await post(`${base}/${agents[0].agentId}/rewind`, { messageId: "m", mode: "everything" })).status === 400, "unknown mode");
    await v.close();
  });
  if (agents.length && w > 900 && !dark) await check(`${label}: 이 메시지로 되돌리기 asks first, says why when it fails, and puts the message back in the box`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    await v.addInitScript(injectRewind, { id: agents[0].agentId });
    const calls = [];
    let answer = { status: 409, json: { error: "이 메시지는 되돌릴 수 없는 위치입니다.", code: "rewind_failed" } };
    await v.route("**/agents/*/rewind", (r) => { calls.push(r.request().postDataJSON()); return r.fulfill(answer); });
    await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".msg.user .bubble.tappable");
    const bubble = v.locator(".msg.user .bubble.tappable").last();
    const text = (await bubble.innerText()).trim();
    const open = async () => { await bubble.click(); await v.locator(".user-menu button", { hasText: "이 메시지로 되돌리기" }).click(); };
    await open();
    const modes = await v.locator(".user-menu button").allInnerTexts();
    assert(["대화만", "파일만", "대화와 파일 모두"].every((t) => modes.some((m) => m.includes(t))), `modes: ${modes.join(" | ")}`);
    // Asked first: nothing is sent until the red button.
    await v.locator(".user-menu button", { hasText: "대화와 파일 모두" }).click();
    assert(/되돌릴 수 없습니다/.test(await v.locator(".user-menu").innerText()) && calls.length === 0, "asks before doing it");
    await v.locator(".user-menu button", { hasText: "취소" }).click();
    assert(calls.length === 0 && /직전으로 되돌리기/.test(await v.locator(".user-menu").innerText()), "cancel goes back, nothing was sent");
    // The host says no: the reason shows, the menu stays, the box is untouched.
    await v.locator(".user-menu button", { hasText: "대화만" }).click();
    await v.locator(".user-menu button", { hasText: /^되돌리기$/ }).click();
    await v.waitForFunction(() => /되돌릴 수 없는 위치/.test(document.querySelector(".user-menu")?.innerText ?? ""));
    assert(calls.length === 1 && calls[0].mode === "conversation" && calls[0].messageId, `asked once: ${JSON.stringify(calls)}`);
    assert((await v.locator(".composer textarea").inputValue()) === "", "a failed rewind leaves the box alone");
    // It works: the message is in the box to be changed. Files only leaves the box alone.
    answer = { status: 200, json: { ok: true } };
    await v.locator(".user-menu button", { hasText: "대화와 파일 모두" }).click();
    await v.locator(".user-menu button", { hasText: /^되돌리기$/ }).click();
    await v.waitForFunction(() => !document.querySelector(".user-menu"));
    assert(calls.at(-1).mode === "both" && (await v.locator(".composer textarea").inputValue()) === text, `box: ${JSON.stringify(await v.locator(".composer textarea").inputValue())}`);
    await v.locator(".composer textarea").fill("");
    await open();
    await v.locator(".user-menu button", { hasText: "파일만" }).click();
    await v.locator(".user-menu button", { hasText: /^되돌리기$/ }).click();
    await v.waitForFunction(() => !document.querySelector(".user-menu"));
    assert(calls.at(-1).mode === "files" && (await v.locator(".composer textarea").inputValue()) === "", "files only does not touch the box");
    await v.close();
  });
  if (agents.length && w > 900 && !dark) await check(`${label}: 저장 under a reply opens a small menu, the buttons beside it stay put, 메모로 saves it`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`); await v.waitForSelector(".msg.assistant .msg-save");
    const msg = v.locator(".msg.assistant").last();
    await msg.hover();
    const read = msg.locator("button", { hasText: "읽기" });
    const before = await read.boundingBox();
    await msg.locator(".msg-save > button").click();
    await v.waitForSelector(".msg-save-list");
    const during = await read.boundingBox();
    assert(before && during && Math.abs(before.x - during.x) < 1 && Math.abs(before.y - during.y) < 1, `읽기 moved: ${JSON.stringify([before, during])}`);
    const notes = (await api("GET", "/api/records/notes")).items.length;
    await v.locator(".msg-save-list button", { hasText: "메모로" }).click();
    await v.waitForSelector(".msg-save-list .msg-save-done");
    assert((await api("GET", "/api/records/notes")).items.length === notes + 1, "saved as a memo");
    assert(/✓/.test(await v.locator(".msg-save-list button", { hasText: "메모로" }).innerText()), "the saved one is checked");
    await v.mouse.click(5, 5); await v.waitForTimeout(200);
    assert((await v.locator(".msg-save-list").count()) === 0, "closes on a click outside");
    await v.close();
  });
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
    if (!dark) await check(`${label}: subagents show beside 자동 허용 and open their conversation`, async () => {
      const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
      const sub = { id: "s1", parentSubagentId: null, provider: "claude", title: "코드 훑어보기", description: null, subtitle: null, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      let none = false;
      await v.route("**/subagents", (r) => r.fulfill({ json: { subagents: none ? [] : [sub] } }));
      await v.route("**/subagents/s1/timeline*", (r) => r.fulfill({ json: { entries: [{ seq: 1, timestamp: new Date().toISOString(), item: { type: "user_message", text: "파일 세 개를 읽어라" } }, { seq: 2, timestamp: new Date().toISOString(), item: { type: "assistant_message", text: "세 파일을 읽었습니다" } }], hasOlder: false, error: null } }));
      await v.goto(B + "/"); await v.waitForSelector(".app-shell");
      await v.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      // On a phone the chips are in the ⋯ sheet.
      if (w < 700) { await v.waitForSelector(".agent-more-phone"); await v.locator(".agent-more-phone").click(); }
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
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
  }
  if (agents.length) {
    await check(`${label}: ⋯ → 다시 로드 reopens the agent and keeps the conversation`, async () => {
      await p.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await p.waitForSelector(".msg.assistant", { timeout: 15_000 });
      const before = await p.locator(".msg.assistant").count();
      await p.locator(".agent-page .agent-more-phone, .agent-page button[aria-label='더 보기']").first().click();
      await p.locator("[role='menuitem']:text-is('다시 로드')").click();
      await p.waitForTimeout(3000);
      assert(!(await p.locator(".agent-menu-error").count()), `error: ${await p.locator(".agent-menu-error").innerText().catch(() => "")}`);
      await p.goto(B + `/#/agent/${agents[0].hostId}/${agents[0].agentId}`);
      await p.waitForSelector(".msg.assistant", { timeout: 15_000 });
      assert((await p.locator(".msg.assistant").count()) >= before, "conversation lost");
    });
  }
  if (agents.length && !dark) await check(`${label}: the model menu moves the chat to another AI: the next message goes there, 취소 keeps it`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    const a = agents[0];
    const sent = [];
    await v.route(`**/api/hosts/${a.hostId}/providers`, (r) => r.fulfill({ json: [
      { provider: "kiro", label: "Kiro", defaultModeId: null, modes: [], models: [{ id: "auto", label: "Auto", isDefault: true, thinkingOptions: [] }] },
      { provider: "claude", label: "Claude Code", defaultModeId: null, modes: [], models: [{ id: "claude-sonnet", label: "Sonnet", isDefault: true, thinkingOptions: [] }, { id: "claude-haiku", label: "Haiku", isDefault: false, thinkingOptions: [] }] },
    ] }));
    await v.route(`**/api/hosts/${a.hostId}/agents/${a.agentId}/send`, (r) => { sent.push(r.request().postDataJSON()); return r.fulfill({ json: { ok: true, messageId: null, queued: false } }); });
    await v.goto(B + `/#/agent/${a.hostId}/${a.agentId}`); await v.waitForSelector(".composer textarea");
    const pick = async () => {
      await v.locator(".model-btn").first().click();
      await v.waitForSelector(".model-list .agent-menu-label:text('다른 AI로 바꾸기')");
      assert(!(await v.locator(".model-list button", { hasText: /^Kiro/ }).count()), "its own AI is not offered");
      await v.locator(".model-list button", { hasText: "Claude Code" }).click();
      await v.waitForSelector(".switch-line");
    };
    await pick();
    assert(/Claude Code · Sonnet/.test(await v.locator(".switch-line").innerText()), "says where the next message goes");
    await v.locator(".switch-line button", { hasText: "취소" }).click();
    await v.waitForSelector(".switch-line", { state: "detached" });
    await pick();
    await v.locator(".composer textarea").fill("이어서 해줘");
    await v.locator(".composer textarea").press("Enter");
    await v.waitForSelector(".switch-line", { state: "detached" });
    assert(sent.length === 1 && sent[0].text === "이어서 해줘" && JSON.stringify(sent[0].switchTo) === JSON.stringify({ provider: "claude", model: "claude-sonnet" }), `sent with the switch: ${JSON.stringify(sent)}`);
    await v.close();
  });
  if (agents.length && !dark) await check(`${label}: 🌐 in a chat shows the hub browser beside it like the terminal: the agent's tab live, a new tab, closing`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    const a = agents[0];
    const jpeg = Buffer.from((await v.evaluate(() => { const c = document.createElement("canvas"); c.width = 1280; c.height = 800; const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, 1280, 800); x.fillStyle = "#111"; x.font = "64px sans-serif"; x.fillText("Example Domain", 80, 160); return c.toDataURL("image/jpeg", 0.8); })).split(",")[1], "base64");
    const id1 = "1f7615f0-d301-4b05-930b-12bf0851bba4", id2 = "2a7615f0-d301-4b05-930b-12bf0851bba4";
    const tab = (browserId, title, agentId) => ({ browserId, hostId: a.hostId, hostLabel: "테스트", agentId, agentTitle: null, workspaceId: "w-other", url: "https://example.com/", title, openedAt: new Date().toISOString(), usedAt: new Date().toISOString() });
    let tabs = [tab(id1, "Example Domain", a.agentId), tab("3b7615f0-d301-4b05-930b-12bf0851bba4", "남의 탭", "someone-else")];
    let opened = null;
    await v.route("**/api/browser-host", (r) => r.fulfill({ json: { enabled: true, problem: null, tabs: tabs.length, hosts: 1, allowPrivate: false, mode: "remote" } }));
    await v.route("**/api/browser/tabs", (r) => {
      if (r.request().method() === "POST") { opened = r.request().postDataJSON(); tabs = [tab(id2, "새 탭", a.agentId), ...tabs]; return r.fulfill({ json: { browserId: id2 } }); }
      return r.fulfill({ json: { tabs } });
    });
    await v.route("**/api/browser/tabs/*/view*", (r) => r.fulfill({ body: jpeg, contentType: "image/jpeg" }));
    await v.route("**/api/browser/tabs/*/input", (r) => r.fulfill({ json: { ok: true } }));
    await v.route(`**/api/browser/tabs/${id2}`, (r) => { tabs = tabs.filter((t) => t.browserId !== id2); return r.fulfill({ json: { closed: true } }); });
    await v.goto(B + `/#/agent/${a.hostId}/${a.agentId}`); await v.waitForSelector(".composer textarea");
    if (w > 900) {
      const btn = v.locator(".pane-actions button[aria-label='브라우저']");
      await btn.waitFor();
      assert(/1/.test(await btn.innerText()), "the button counts this agent's tab only");
      await btn.click();
    } else {
      await v.locator(".agent-more-phone").click();
      await v.locator(".side-action", { hasText: "브라우저" }).click();
    }
    await v.waitForSelector("[data-browser-panel] .browser-shot");
    await v.waitForFunction(() => document.querySelector("[data-browser-panel] .browser-shot")?.naturalWidth === 1280);
    assert(!(await v.locator("[data-browser-panel]").innerText()).includes("남의 탭"), "another agent's tab is not shown");
    const chatShown = await v.locator(".agent-body > .timeline").isVisible();
    if (w > 900) assert(chatShown, "the chat stays beside it on a computer");
    else assert(!chatShown && !(await v.locator(".agent-page > .composer").isVisible()), "on a phone the browser takes the chat's place");
    const shot = await v.locator("[data-browser-panel] .browser-shot").boundingBox();
    assert(shot.width > 200 && shot.x >= 0 && shot.x + shot.width <= w + 1, `picture fits: ${JSON.stringify(shot)}`);
    await v.locator("[data-browser-panel] input[aria-label='새 탭 주소']").fill("example.org");
    await v.locator("[data-browser-panel] button", { hasText: "새 탭" }).click();
    await v.waitForSelector("[data-browser-panel] .browser-side-tabs");
    assert(opened && opened.agentId === a.agentId && opened.hostId === a.hostId && opened.url === "example.org", JSON.stringify(opened));
    assert(/새 탭/.test(await v.locator("[data-browser-panel] .browser-side-tabs .chip.on").innerText()), "the new tab is shown");
    const overflow = await v.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert(!overflow, "no sideways scroll");
    if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/chat-browser-${w}.png` });
    await v.locator("[data-browser-panel] .browser-view button[aria-label='탭 닫기']").click();
    await v.waitForFunction(() => !document.querySelector("[data-browser-panel] .browser-side-tabs"));
    await v.locator(w > 900 ? ".pane-actions button[aria-label='브라우저']" : ".agent-head button[aria-label='브라우저']").click();
    await v.waitForSelector("[data-browser-panel]", { state: "detached" });
    assert(await v.locator(".agent-body > .timeline").isVisible(), "back to the chat");
    await v.close();
  });
  if (agents.length && !dark && w > 900) await check(`${label}: in the split view 🌐 opens the hub browser as a pane of its own, like the terminal`, async () => {
    const v = await browser.newPage({ storageState, viewport: { width: w, height: h } });
    const a = agents[0];
    const jpeg = Buffer.from((await v.evaluate(() => { const c = document.createElement("canvas"); c.width = 1280; c.height = 800; const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, 1280, 800); x.fillStyle = "#111"; x.font = "64px sans-serif"; x.fillText("Example Domain", 80, 160); return c.toDataURL("image/jpeg", 0.8); })).split(",")[1], "base64");
    const tabs = [{ browserId: "1f7615f0-d301-4b05-930b-12bf0851bba4", hostId: a.hostId, hostLabel: "테스트", agentId: a.agentId, agentTitle: null, workspaceId: "w", url: "https://example.com/", title: "Example Domain", openedAt: new Date().toISOString(), usedAt: new Date().toISOString() }];
    await v.route("**/api/browser-host", (r) => r.fulfill({ json: { enabled: true, problem: null, tabs: 1, hosts: 1, allowPrivate: false, mode: "remote" } }));
    await v.route("**/api/browser/tabs", (r) => r.fulfill({ json: { tabs } }));
    await v.route("**/api/browser/tabs/*/view*", (r) => r.fulfill({ body: jpeg, contentType: "image/jpeg" }));
    await v.goto(B + `/#/?open=${encodeURIComponent(a.hostId)}/${encodeURIComponent(a.agentId)}`);
    const btn = v.locator(".agent-page.pane .pane-actions a[aria-label='브라우저']").first();
    await btn.waitFor({ timeout: 15_000 });
    await btn.click();
    await v.waitForSelector(".tool-pane [data-browser-panel] .browser-shot");
    assert(/\/browser/.test(decodeURIComponent(await v.evaluate(() => location.hash))), "the pane is in the address");
    assert(/브라우저/.test(await v.locator(".tool-pane .tool-title").innerText()), "pane title");
    const panes = await v.locator(".agent-page.pane").count();
    assert(panes >= 2, `chat and browser side by side: ${panes}`);
    if (process.env.E2E_SHOTS) await v.screenshot({ path: `${process.env.E2E_SHOTS}/pane-browser-${w}.png` });
    await btn.click();
    await v.waitForSelector(".tool-pane [data-browser-panel]", { state: "detached" });
    await v.close();
  });
}
