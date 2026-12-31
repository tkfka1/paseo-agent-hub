import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { BrowserHosts, browserHostConfig, browserHostProblem } from "../server/browserHost.js";
import { assertPublicUrl, isPrivateAddress } from "../server/browserGuard.js";
import { HUB_BROWSER_COMMANDS, HubBrowser } from "../server/browserTabs.js";

function chromiumPath(): string | null {
  if (process.env.PLAYWRIGHT_CHROMIUM && existsSync(process.env.PLAYWRIGHT_CHROMIUM)) return process.env.PLAYWRIGHT_CHROMIUM;
  const root = join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(root)) return null;
  for (const dir of readdirSync(root).filter((d) => d.startsWith("chromium_headless_shell"))) {
    for (const sub of readdirSync(join(root, dir))) {
      const p = join(root, dir, sub, "chrome-headless-shell");
      if (existsSync(p)) return p;
    }
  }
  return null;
}

test("private, loopback, link-local and cluster addresses are refused", async () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "172.16.0.1", ["192", "168", "1", "5"].join("."), "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateAddress(a), true, a);
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPrivateAddress(a), false, a);
  for (const u of ["http://localhost:8787/", "http://169.254.169.254/latest/meta-data", "http://agent-hub.agent-hub.svc.cluster.local/", "http://kubernetes/", "http://[::1]/", "http://10.0.0.5/", "file:///etc/passwd", "ftp://example.com/"])
    await assert.rejects(assertPublicUrl(u), u);
  await assertPublicUrl("http://127.0.0.1:1/", true);
  await assertPublicUrl("http://8.8.8.8/");
});

test("the browser host is off unless HUB_BROWSER=1 and explains why", () => {
  assert.equal(browserHostConfig({}).enabled, false);
  assert.match(browserHostProblem(browserHostConfig({})) ?? "", /HUB_BROWSER=1/);
  const on = browserHostConfig({ HUB_BROWSER: "1", HUB_BROWSER_EXECUTABLE: "/nope/chrome" });
  assert.equal(on.enabled, true);
  assert.match(browserHostProblem(on) ?? "", /경로에 파일이 없습니다/);
  assert.equal(browserHostProblem(browserHostConfig({ HUB_BROWSER: "1" })), null);
});

test("upload is not offered: it would read files from the hub's disk", () => {
  assert.equal((HUB_BROWSER_COMMANDS as readonly string[]).includes("upload"), false);
  assert.equal(HUB_BROWSER_COMMANDS.length, 21);
});

test("registers with the daemon and answers a request, or says why it cannot", async () => {
  const sent: any[] = [];
  let register: any = null;
  let update: ((m: any) => void) | null = null;
  const client = {
    registerBrowserHost: (r: any) => ((register = r), { subscribe: (h: any) => (update = h.update), release: async () => {} }),
    subscribeRawMessages: () => () => {},
    sendBrowserAutomationExecuteResponse: (r: any) => sent.push(r),
  };
  const fake = { tabCount: 0, execute: async (c: any) => (c.command === "list_tabs" ? { result: { command: "list_tabs", tabs: [] }, dialogs: [] } : Promise.reject(Object.assign(new Error("x"), { code: "browser_denied", retryable: false }))), close: async () => {} } as any;
  const hosts = new BrowserHosts({ enabled: true, allowPrivate: false, noSandbox: false }, "agent-hub", fake);
  const detach = hosts.attach("h1", client);
  assert.equal(register.hostKind, "agent-hub");
  assert.match(register.instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(register.supportedCommands.includes("new_tab"), true);
  assert.equal(hosts.status().hosts, 1);
  update!({ type: "browser.automation.execute.request", requestId: "r1", command: { command: "list_tabs", args: {} } });
  update!({ type: "browser.automation.execute.request", requestId: "r1", command: { command: "list_tabs", args: {} } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.length, 1, "a repeated request is answered once");
  assert.deepEqual(sent[0].payload, { requestId: "r1", ok: true, result: { command: "list_tabs", tabs: [] } });
  update!({ type: "browser.automation.execute.request", requestId: "r2", command: { command: "navigate", args: {} } });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent[1].payload.ok, false);
  detach();
  assert.equal(hosts.status().hosts, 0);
});

const exe = chromiumPath();
test("real Chromium: open, read, click, fill, screenshot, evaluate, and refuse internal pages", { skip: exe ? false : "no Chromium found" }, async () => {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<title>허브 시험</title><h1>안녕</h1><input aria-label="이름"><button onclick="document.title='눌림'">누르기</button><script>console.log('hello-log')</script>`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const url = `http://127.0.0.1:${port}/`;
  const strict = new HubBrowser({ executablePath: exe!, noSandbox: true });
  const open = new HubBrowser({ executablePath: exe!, noSandbox: true, allowPrivate: true });
  try {
    await assert.rejects(strict.execute({ command: "new_tab", args: { url } }), (e: any) => e.code === "browser_denied");
    const made = await open.execute({ command: "new_tab", args: { url } }, { workspaceId: "w1" });
    const id = made.result.browserId as string;
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(made.result.workspaceId, "w1");
    assert.equal((await open.execute({ command: "list_tabs", args: {} }, { workspaceId: "w1" })).result.tabs.length, 1);
    assert.equal((await open.execute({ command: "list_tabs", args: {} }, { workspaceId: "other" })).result.tabs.length, 0);
    const snap = (await open.execute({ command: "snapshot", args: { browserId: id } })).result;
    assert.equal(snap.title, "허브 시험");
    assert.match(snap.snapshot, /heading "안녕"/);
    const ref = (name: string) => "@" + (snap.snapshot.match(new RegExp(`${name}.*\\[ref=(e\\d+)\\]`)) ?? [])[1];
    await open.execute({ command: "fill", args: { browserId: id, ref: ref('textbox "이름"'), value: "정한교" } });
    const val = await open.execute({ command: "evaluate", args: { browserId: id, function: "() => document.querySelector('input').value" } });
    assert.equal(JSON.parse(val.result.resultJson), "정한교");
    await open.execute({ command: "click", args: { browserId: id, ref: ref('button "누르기"'), button: "left", doubleClick: false, modifiers: [] } });
    assert.equal(JSON.parse((await open.execute({ command: "evaluate", args: { browserId: id, function: "() => document.title" } })).result.resultJson), "눌림");
    const shot = (await open.execute({ command: "screenshot", args: { browserId: id, fullPage: false } })).result;
    assert.equal(shot.mimeType, "image/png");
    assert.equal(shot.width, 1280);
    assert.ok(Buffer.from(shot.dataBase64, "base64").subarray(1, 4).toString() === "PNG");
    const logs = (await open.execute({ command: "logs", args: { browserId: id, maxEntries: 50 } })).result;
    assert.ok(logs.console.some((l: any) => l.message === "hello-log"));
    await assert.rejects(open.execute({ command: "click", args: { browserId: id, ref: "@e999", button: "left", doubleClick: false, modifiers: [] } }), (e: any) => e.code === "browser_stale_ref" || e.code === "browser_timeout");
    await assert.rejects(open.execute({ command: "snapshot", args: { browserId: "00000000-0000-4000-8000-000000000000" } }), (e: any) => e.code === "browser_tab_not_found");
    await assert.rejects(strict.execute({ command: "navigate", args: { browserId: id, url: "http://169.254.169.254/" } }), (e: any) => e.code === "browser_tab_not_found");
    await open.execute({ command: "close_tab", args: { browserId: id } });
    assert.equal(open.tabCount, 0);
  } finally {
    await Promise.all([strict.close(), open.close()]);
    server.close();
  }
});

test("a separate browser server: the hub connects to it instead of starting Chromium", { skip: exe ? false : "no Chromium found" }, async () => {
  const { chromium } = (await import("playwright-core")) as any;
  const remote = await chromium.launchServer({ executablePath: exe!, args: ["--no-sandbox"], wsPath: "/s3cret-path" });
  const web = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end("<title>원격</title><h1>remote ok</h1>");
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(web.address() as any).port}/`;
  const hub = new HubBrowser({ wsEndpoint: remote.wsEndpoint(), allowPrivate: true });
  try {
    assert.equal(browserHostConfig({ HUB_BROWSER_WS: "ws://browser:3000/x" }).enabled, true, "HUB_BROWSER_WS alone turns it on");
    assert.match(browserHostProblem(browserHostConfig({ HUB_BROWSER_WS: "http://nope" })) ?? "", /ws:\/\//);
    assert.equal(browserHostConfig({ HUB_BROWSER_WS: "ws://browser:3000/", HUB_BROWSER_WS_PATH: "/abc" }).wsEndpoint, "ws://browser:3000/abc");
    assert.equal(browserHostConfig({ HUB_BROWSER_WS: "ws://browser:3000/x" }).wsEndpoint, "ws://browser:3000/x");
    assert.equal(browserHostProblem(browserHostConfig({ HUB_BROWSER_WS: "ws://browser:3000/x" })), null);
    const made = await hub.execute({ command: "new_tab", args: { url } }, { workspaceId: "w" });
    const snap = (await hub.execute({ command: "snapshot", args: { browserId: made.result.browserId } })).result;
    assert.equal(snap.title, "원격");
    assert.match(snap.snapshot, /remote ok/);
    // The server going away is reported, and the next command starts over.
    await remote.close();
    await assert.rejects(hub.execute({ command: "snapshot", args: { browserId: made.result.browserId } }), (e: any) => ["browser_tab_not_found", "browser_tab_closed", "browser_unknown_error"].includes(e.code));
    await assert.rejects(hub.execute({ command: "new_tab", args: {} }, { workspaceId: "w" }), (e: any) => e.code === "browser_unsupported");
  } finally {
    await hub.close();
    await remote.close().catch(() => {});
    web.close();
  }
});

test("an agent's tabs close with it; idle tabs close; a person can click, type and navigate", { skip: exe ? false : "no Chromium found" }, async () => {
  const web = createServer((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<title>입력</title><input id="q" style="position:absolute;left:10px;top:10px;width:300px;height:40px"><button id="b" style="position:absolute;left:10px;top:80px;width:120px;height:40px" onclick="document.title='눌림 '+document.getElementById('q').value">go</button>`);
  });
  await new Promise<void>((r) => web.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(web.address() as any).port}/`;
  const b = new HubBrowser({ executablePath: exe!, noSandbox: true, allowPrivate: true });
  const hosts = new BrowserHosts({ enabled: true, allowPrivate: true, noSandbox: true }, "agent-hub", b);
  const { EventEmitter } = await import("node:events");
  const manager = new EventEmitter();
  const stop = hosts.follow(manager);
  try {
    const a1 = (await b.execute({ command: "new_tab", args: { url } }, { workspaceId: "w", agentId: "agent-1", hostId: "h1" })).result.browserId;
    await b.execute({ command: "new_tab", args: { url } }, { workspaceId: "w", agentId: "agent-1", hostId: "h1" });
    const a2 = (await b.execute({ command: "new_tab", args: { url } }, { workspaceId: "w", agentId: "agent-2", hostId: "h1" })).result.browserId;
    const listed = await b.list();
    assert.equal(listed.length, 3);
    assert.equal(listed.find((t) => t.browserId === a1)?.agentId, "agent-1");
    assert.equal(listed.find((t) => t.browserId === a1)?.hostId, "h1");

    // A person uses agent-2's tab from the hub's screen.
    await b.input(a2, { kind: "click", x: 50, y: 30 });
    await b.input(a2, { kind: "type", text: "한글 ok" });
    await b.input(a2, { kind: "click", x: 50, y: 100 });
    assert.equal(JSON.parse((await b.execute({ command: "evaluate", args: { browserId: a2, function: "() => document.title" } })).result.resultJson), "눌림 한글 ok");
    const shot = await b.view(a2);
    assert.equal(shot.jpeg.subarray(0, 2).toString("hex"), "ffd8");
    assert.equal(shot.width, 1280);
    // The page is laid out at the size it is shown at.
    await b.input(a2, { kind: "resize", width: 390, height: 700 });
    const small = await b.view(a2);
    assert.equal(small.width, 390);
    assert.equal(small.height, 700);
    assert.equal(JSON.parse((await b.execute({ command: "evaluate", args: { browserId: a2, function: "() => innerWidth" } })).result.resultJson), 390);
    // Shown on a phone: the phone version of sites, sharp at the screen's pixel density.
    await b.input(a2, { kind: "resize", width: 390, height: 700, mobile: true, scale: 2 });
    const phone = await b.view(a2);
    assert.equal(phone.width, 390, "clicks stay in the page's CSS pixels");
    assert.equal(phone.jpeg.readUInt16BE(0), 0xffd8);
    const ua = JSON.parse((await b.execute({ command: "evaluate", args: { browserId: a2, function: "() => [navigator.userAgent, devicePixelRatio, innerWidth]" } })).result.resultJson);
    assert.match(ua[0], /iPhone/);
    assert.equal(ua[1], 2);
    const phone2 = await b.view(a2);
    assert.equal(phone2.jpeg.readUInt16BE(0), 0xffd8);
    const after = JSON.parse((await b.execute({ command: "evaluate", args: { browserId: a2, function: "() => devicePixelRatio" } })).result.resultJson);
    assert.equal(after, 2, "the picture does not undo the phone layout");
    await assert.rejects(b.input(a2, { kind: "navigate", url: "http://169.254.169.254/" }), () => true);

    // Archiving agent-1 closes its two tabs and leaves agent-2's.
    manager.emit("agent_rm", { hostId: "h1", agentId: "agent-1" });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual((await b.list()).map((t) => t.agentId), ["agent-2"]);
    // A closed agent too.
    manager.emit("agent", { id: "agent-2", status: "closed" });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(b.tabCount, 0);

    // A tab nobody used for 30 minutes is closed by the sweep.
    const idle = (await b.execute({ command: "new_tab", args: {} }, { agentId: "agent-3" })).result.browserId;
    assert.equal(await b.sweep(Date.now() + 29 * 60_000), 0);
    assert.equal(await b.sweep(Date.now() + 31 * 60_000), 1);
    assert.equal((await b.list()).some((t) => t.browserId === idle), false);
  } finally {
    stop();
    await b.close();
    web.close();
  }
});
