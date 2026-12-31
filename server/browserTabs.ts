import { randomUUID } from "node:crypto";
import { assertPublicUrl } from "./browserGuard.js";

type Any = Record<string, any>;

/** Commands the hub's browser answers. `upload` is left out on purpose: it would read files from the hub's own disk. */
export const HUB_BROWSER_COMMANDS = [
  "list_tabs", "new_tab", "snapshot", "click", "fill", "wait", "type", "keypress", "navigate", "back", "forward", "reload",
  "screenshot", "select", "hover", "drag", "logs", "evaluate", "scroll", "resize", "close_tab",
] as const;

const MAX_TABS = 12;
const SNAPSHOT_LIMIT = 60_000;
const EVALUATE_LIMIT = 100_000;
const ACTION_TIMEOUT_MS = 10_000;

export class BrowserCommandError extends Error {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
  }
}

interface Tab {
  id: string;
  page: Any;
  workspaceId: string;
  /** How the tab is shown by hand (phone layout, pixel density), so it is set again only when it changes. */
  shown?: { mobile: boolean; scale: number; width: number; height: number };
  /** Kept open: what it overrides (size, phone, user agent) lasts only while the session does. */
  cdp?: Any;
  /** Who opened it, so the tab can be closed with its agent and shown on the hub's 브라우저 screen. */
  agentId: string | null;
  hostId: string | null;
  openedAt: number;
  usedAt: number;
  console: Any[];
  network: Any[];
  dialogs: Any[];
}

/** A tab as the hub's own screen shows it. */
export interface TabView {
  browserId: string;
  hostId: string | null;
  agentId: string | null;
  workspaceId: string;
  url: string;
  title: string;
  openedAt: string;
  usedAt: string;
}

/** What a person does on the 브라우저 screen. */
export type TabInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "type"; text: string }
  | { kind: "key"; key: string }
  | { kind: "scroll"; deltaY: number; deltaX?: number }
  | { kind: "navigate"; url: string }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" }
  | { kind: "resize"; width: number; height: number; mobile?: boolean; scale?: number };

/** What a phone's browser says it is, so sites send their phone pages to a tab shown on a phone. */
const MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

/** Tabs nobody used for this long are closed (an agent that forgot to close its tab). */
export const IDLE_TAB_MS = 30 * 60_000;

export interface BrowserOptions {
  /** A Playwright server (`playwright run-server`) to use instead of starting a Chromium here. */
  wsEndpoint?: string;
  executablePath?: string;
  allowPrivate?: boolean;
  noSandbox?: boolean;
}

/** One headless Chromium shared by every daemon connection, started on first use and closed when idle. */
export class HubBrowser {
  private browser: Any | null = null;
  private context: Any | null = null;
  private starting: Promise<Any> | null = null;
  private readonly tabs = new Map<string, Tab>();

  private sweeper: NodeJS.Timeout | null = null;

  constructor(private readonly options: BrowserOptions = {}) {}

  /** The tabs, newest first, for the hub's 브라우저 screen. */
  async list(): Promise<TabView[]> {
    const tabs = await Promise.all(
      [...this.tabs.values()].map(async (t) => ({
        browserId: t.id,
        hostId: t.hostId,
        agentId: t.agentId,
        workspaceId: t.workspaceId,
        url: t.page.url(),
        title: await t.page.title().catch(() => ""),
        openedAt: new Date(t.openedAt).toISOString(),
        usedAt: new Date(t.usedAt).toISOString(),
      })),
    );
    return tabs.sort((a, b) => b.openedAt.localeCompare(a.openedAt));
  }

  /** A JPEG of what the tab shows now, and its viewport size (clicks are given in these pixels). */
  async view(id: string): Promise<{ jpeg: Buffer; width: number; height: number }> {
    const tab = this.tab(id);
    const size = tab.shown ? { width: tab.shown.width, height: tab.shown.height } : (tab.page.viewportSize() ?? { width: 1280, height: 800 });
    // Playwright's own screenshot puts back its window size, which would undo a phone layout.
    const jpeg: Buffer = tab.cdp && tab.shown
      ? Buffer.from((await tab.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 70 })).data, "base64")
      : await tab.page.screenshot({ type: "jpeg", quality: 70, timeout: ACTION_TIMEOUT_MS });
    return { jpeg, width: size.width, height: size.height };
  }

  /** A person using the tab from the hub's screen. */
  async input(id: string, action: TabInput): Promise<void> {
    const tab = this.tab(id);
    tab.usedAt = Date.now();
    const { page } = tab;
    try {
      switch (action.kind) {
        case "click":
          await page.mouse.click(action.x, action.y);
          break;
        case "type":
          await page.keyboard.type(action.text);
          break;
        case "key":
          await page.keyboard.press(action.key);
          break;
        case "scroll":
          await page.mouse.wheel(action.deltaX ?? 0, action.deltaY);
          break;
        case "navigate":
          await assertPublicUrl(action.url, this.options.allowPrivate).catch((e) => Promise.reject(new BrowserCommandError("browser_denied", e.message)));
          await page.goto(action.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
          break;
        case "back":
          await page.goBack({ timeout: ACTION_TIMEOUT_MS });
          break;
        case "forward":
          await page.goForward({ timeout: ACTION_TIMEOUT_MS });
          break;
        case "reload":
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          break;
        case "resize": {
          // The page is laid out at the size it is shown at, like a real browser window; on a phone it
          // also gets the phone version of the site and the screen's pixel density, so it is sharp.
          const want = { mobile: !!action.mobile, scale: Math.max(1, Math.min(3, Math.round(action.scale ?? 1))), width: action.width, height: action.height };
          const was = tab.shown;
          if (was && was.mobile === want.mobile && was.scale === want.scale && was.width === want.width && was.height === want.height) break;
          const emulated = want.mobile || want.scale !== 1;
          if (emulated || was) {
            try {
              tab.cdp ??= await page.context().newCDPSession(page);
              const cdp: Any = tab.cdp!;
              await cdp.send("Emulation.setDeviceMetricsOverride", { width: want.width, height: want.height, deviceScaleFactor: want.scale, mobile: want.mobile });
              await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: want.mobile, maxTouchPoints: want.mobile ? 5 : 0 });
              if (!was || was.mobile !== want.mobile) {
                const ua = want.mobile ? MOBILE_UA : (await page.evaluate("navigator.userAgent")).replace(/HeadlessChrome/g, "Chrome");
                await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua });
              }
            } catch {
              await page.setViewportSize({ width: want.width, height: want.height });
            }
          } else {
            await page.setViewportSize({ width: want.width, height: want.height });
          }
          const reload = !!was && was.mobile !== want.mobile || (!was && want.mobile);
          tab.shown = want;
          // A site picks its phone or computer page when it loads.
          if (reload && page.url().startsWith("http")) await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          break;
        }
      }
    } catch (error) {
      throw toCommandError(error);
    }
  }

  async closeTab(id: string): Promise<boolean> {
    const tab = this.tabs.get(id);
    if (!tab) return false;
    this.tabs.delete(id);
    await tab.page.close().catch(() => {});
    return true;
  }

  /** Closes the tabs an agent opened (it was archived or closed). Returns how many. */
  async closeAgentTabs(agentId: string): Promise<number> {
    const ids = [...this.tabs.values()].filter((t) => t.agentId === agentId).map((t) => t.id);
    for (const id of ids) await this.closeTab(id);
    return ids.length;
  }

  /** Closes tabs unused for IDLE_TAB_MS, and the browser itself when no tab is left. */
  async sweep(now = Date.now()): Promise<number> {
    const idle = [...this.tabs.values()].filter((t) => now - t.usedAt > IDLE_TAB_MS).map((t) => t.id);
    for (const id of idle) await this.closeTab(id);
    if (!this.tabs.size && this.browser) await this.close();
    return idle.length;
  }

  private startSweeper(): void {
    if (this.sweeper) return;
    this.sweeper = setInterval(() => void this.sweep().catch(() => {}), 60_000);
    this.sweeper.unref?.();
  }

  get tabCount(): number {
    return this.tabs.size;
  }

  private async ensure(): Promise<Any> {
    if (this.context) return this.context;
    this.starting ??= (async () => {
      const { chromium } = (await import("playwright-core")) as Any;
      const browser = this.options.wsEndpoint
        ? await chromium.connect(this.options.wsEndpoint, { timeout: 15_000 })
        : await chromium.launch({
            headless: true,
            ...(this.options.executablePath ? { executablePath: this.options.executablePath } : {}),
            ...(this.options.noSandbox ? { args: ["--no-sandbox"] } : {}),
          });
      browser.on("disconnected", () => {
        this.browser = null;
        this.context = null;
        this.starting = null;
        this.tabs.clear();
      });
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: false, serviceWorkers: "block" });
      context.setDefaultTimeout(ACTION_TIMEOUT_MS);
      // Every request (also redirects and sub-resources) goes through the same address check as the first one.
      await context.route("**/*", async (route: Any) => {
        try {
          await assertPublicUrl(route.request().url(), this.options.allowPrivate);
          await route.continue();
        } catch {
          await route.abort("blockedbyclient");
        }
      });
      this.browser = browser;
      this.context = context;
      return context;
    })();
    try {
      return await this.starting;
    } catch (error) {
      this.starting = null;
      throw new BrowserCommandError("browser_unsupported", `허브 브라우저를 시작하지 못했습니다: ${(error as Error).message.split("\n")[0]}`);
    }
  }

  async close(): Promise<void> {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    const browser = this.browser;
    this.browser = null;
    this.context = null;
    this.starting = null;
    this.tabs.clear();
    await browser?.close().catch(() => {});
  }

  private tab(id: string): Tab {
    const tab = this.tabs.get(id);
    if (tab) tab.usedAt = Date.now();
    if (!tab) throw new BrowserCommandError("browser_tab_not_found", "이 탭을 찾을 수 없습니다. browser_list_tabs로 다시 확인하세요.");
    return tab;
  }

  private target(tab: Tab, ref: string): Any {
    return tab.page.locator(`aria-ref=${ref.replace(/^@/, "")}`);
  }

  private async withDialogs(tab: Tab | null, run: () => Promise<Any>): Promise<{ result: Any; dialogs: Any[] }> {
    const result = await run();
    const dialogs = tab ? tab.dialogs.splice(0) : [];
    return { result, dialogs };
  }

  /** Runs one command from the daemon and returns `{ result, dialogs }`, or throws a BrowserCommandError. */
  async execute(command: Any, scope: { workspaceId?: string; agentId?: string; hostId?: string } = {}): Promise<{ result: Any; dialogs: Any[] }> {
    const name = command.command as string;
    const args = (command.args ?? {}) as Any;
    try {
      if (name === "list_tabs") {
        const tabs = await Promise.all(
          [...this.tabs.values()]
            .filter((t) => !scope.workspaceId || t.workspaceId === scope.workspaceId)
            .map(async (t) => ({
              browserId: t.id,
              workspaceId: t.workspaceId,
              url: t.page.url(),
              title: await t.page.title().catch(() => ""),
              isActive: false,
              isLoading: false,
            })),
        );
        return { result: { command: name, tabs }, dialogs: [] };
      }
      if (name === "new_tab") {
        if (this.tabs.size >= MAX_TABS) throw new BrowserCommandError("browser_denied", `탭은 ${MAX_TABS}개까지 열 수 있습니다.`);
        if (args.url) await assertPublicUrl(args.url, this.options.allowPrivate).catch((e) => Promise.reject(new BrowserCommandError("browser_denied", e.message)));
        const context = await this.ensure();
        const page = await context.newPage();
        const now = Date.now();
        const tab: Tab = { id: randomUUID(), page, workspaceId: scope.workspaceId ?? "hub", agentId: scope.agentId ?? null, hostId: scope.hostId ?? null, openedAt: now, usedAt: now, console: [], network: [], dialogs: [] };
        this.startSweeper();
        this.tabs.set(tab.id, tab);
        page.on("console", (m: Any) => {
          tab.console.push({ level: m.type(), message: m.text().slice(0, 2000), timestamp: Date.now() });
          if (tab.console.length > 200) tab.console.shift();
        });
        page.on("response", (r: Any) => {
          tab.network.push({ url: r.url().slice(0, 500), method: r.request().method(), status: r.status(), startTime: Date.now(), duration: 0 });
          if (tab.network.length > 200) tab.network.shift();
        });
        page.on("dialog", (d: Any) => {
          tab.dialogs.push({ type: d.type(), message: d.message().slice(0, 1000), action: d.type() === "alert" ? "accepted" : "dismissed", timestamp: Date.now() });
          void (d.type() === "alert" ? d.accept() : d.dismiss()).catch(() => {});
        });
        page.on("close", () => this.tabs.delete(tab.id));
        if (args.url) await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch((e: Error) => {
          if (/blockedbyclient/i.test(e.message)) throw new BrowserCommandError("browser_denied", "내부 주소는 열 수 없습니다.");
          throw e;
        });
        return { result: { command: name, browserId: tab.id, workspaceId: tab.workspaceId, url: page.url() || args.url || "about:blank" }, dialogs: [] };
      }
      const tab = this.tab(args.browserId);
      const { page } = tab;
      const done = (result: Any) => this.withDialogs(tab, async () => ({ command: name, browserId: tab.id, ...result }));
      switch (name) {
        case "snapshot": {
          let text: string = await page.ariaSnapshot({ mode: "ai", timeout: ACTION_TIMEOUT_MS });
          const truncated = text.length > SNAPSHOT_LIMIT;
          if (truncated) text = text.slice(0, SNAPSHOT_LIMIT);
          return done({
            workspaceId: tab.workspaceId, url: page.url(), title: await page.title().catch(() => ""), format: "aria-yaml", snapshot: text, truncated,
            stats: { nodeCount: text.split("\n").length, refCount: (text.match(/\[ref=e\d+\]/g) ?? []).length, textLength: text.length },
          });
        }
        case "click": {
          const el = this.target(tab, args.ref);
          const box = await el.boundingBox().catch(() => null);
          await el.click({ button: args.button, clickCount: args.doubleClick ? 2 : 1, modifiers: args.modifiers });
          return done({ ref: args.ref, ...(box ? { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } : {}) });
        }
        case "fill":
          await this.target(tab, args.ref).fill(args.value);
          return done({ ref: args.ref });
        case "type":
          if (args.ref) await this.target(tab, args.ref).focus();
          await page.keyboard.type(args.text);
          return done({ ...(args.ref ? { ref: args.ref } : {}) });
        case "keypress":
          if (args.ref) await this.target(tab, args.ref).focus();
          await page.keyboard.press(args.key);
          return done({ key: args.key, ...(args.ref ? { ref: args.ref } : {}) });
        case "wait": {
          const timeout = args.timeoutMs ?? 5000;
          if (args.text) await page.waitForFunction("(t) => document.body && document.body.innerText.includes(t)", args.text, { timeout });
          else await page.waitForFunction("(u) => location.href.includes(u)", args.url, { timeout });
          return done({ matched: args.text ? "text" : "url" });
        }
        case "navigate":
          await assertPublicUrl(args.url, this.options.allowPrivate).catch((e) => Promise.reject(new BrowserCommandError("browser_denied", e.message)));
          await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
          return done({ url: page.url() });
        case "back":
          await page.goBack({ timeout: ACTION_TIMEOUT_MS });
          return done({});
        case "forward":
          await page.goForward({ timeout: ACTION_TIMEOUT_MS });
          return done({});
        case "reload":
          await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
          return done({});
        case "screenshot": {
          const png: Buffer = tab.cdp && tab.shown && !args.fullPage
            ? Buffer.from((await tab.cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64")
            : await page.screenshot({ fullPage: !!args.fullPage, type: "png" });
          return done({ mimeType: "image/png", dataBase64: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
        }
        case "select":
          await this.target(tab, args.ref).selectOption(args.value);
          return done({ ref: args.ref, value: args.value });
        case "hover":
          await this.target(tab, args.ref).hover();
          return done({ ref: args.ref });
        case "drag":
          await this.target(tab, args.sourceRef).dragTo(this.target(tab, args.targetRef));
          return done({ sourceRef: args.sourceRef, targetRef: args.targetRef });
        case "logs":
          return done({ console: tab.console.slice(-args.maxEntries), network: tab.network.slice(-args.maxEntries) });
        case "evaluate": {
          // A function written as text is not called by Playwright, so call it here (with the element when a ref is given).
          const raw = args.ref
            ? await this.target(tab, args.ref).evaluate((el: any, fn: string) => (0, eval)(`(${fn})`)(el), args.function)
            : await page.evaluate(`(${args.function})()`);
          let json = JSON.stringify(raw === undefined ? null : raw) ?? "null";
          const truncated = json.length > EVALUATE_LIMIT;
          if (truncated) json = json.slice(0, EVALUATE_LIMIT);
          return done({ resultJson: json, truncated });
        }
        case "scroll":
          if (args.ref) await this.target(tab, args.ref).hover();
          await page.mouse.wheel(args.deltaX, args.deltaY);
          return done({ ...(args.ref ? { ref: args.ref } : {}), deltaX: args.deltaX, deltaY: args.deltaY });
        case "resize":
          tab.shown = undefined;
          await page.setViewportSize({ width: args.width, height: args.height });
          return done({ width: args.width, height: args.height });
        case "close_tab":
          this.tabs.delete(tab.id);
          await page.close();
          return { result: { command: name, browserId: tab.id }, dialogs: [] };
        default:
          throw new BrowserCommandError("browser_unsupported", `허브 브라우저는 ${name} 명령을 지원하지 않습니다.`);
      }
    } catch (error) {
      throw toCommandError(error);
    }
  }
}

function toCommandError(error: unknown): BrowserCommandError {
  if (error instanceof BrowserCommandError) return error;
  const message = (error as Error)?.message ?? String(error);
  const first = message.split("\n")[0] ?? message;
  if (/Timeout .*exceeded|timed out/i.test(message)) return new BrowserCommandError("browser_timeout", first, true);
  if (/aria-ref|strict mode violation|no element|resolved to 0/i.test(message)) return new BrowserCommandError("browser_stale_ref", "이 요소를 찾을 수 없습니다. browser_snapshot으로 화면을 다시 읽으세요.", true);
  if (/Target (page|closed)|has been closed/i.test(message)) return new BrowserCommandError("browser_tab_closed", "탭이 닫혔습니다.");
  if (/blockedbyclient/i.test(message)) return new BrowserCommandError("browser_denied", "내부 주소는 열 수 없습니다.");
  return new BrowserCommandError("browser_unknown_error", first.slice(0, 500));
}
