import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { BrowserCommandError, HUB_BROWSER_COMMANDS, HubBrowser } from "./browserTabs.js";

type Any = Record<string, any>;

export interface BrowserHostConfig {
  enabled: boolean;
  /** A separate browser server the hub connects to (`ws://…`). It holds the secret path, so it is never shown. */
  wsEndpoint?: string;
  executablePath?: string;
  allowPrivate: boolean;
  noSandbox: boolean;
}

/** HUB_BROWSER=1 turns the hub's own headless browser on; HUB_BROWSER_EXECUTABLE points at a Chromium. */
export function browserHostConfig(env: NodeJS.ProcessEnv = process.env): BrowserHostConfig {
  const executablePath = env.HUB_BROWSER_EXECUTABLE?.trim() || undefined;
  // The address and its secret path can come apart (the path is kept in a secret of its own).
  const base = env.HUB_BROWSER_WS?.trim().replace(/\/+$/, "");
  const secretPath = env.HUB_BROWSER_WS_PATH?.trim().replace(/^\/+/, "");
  const wsEndpoint = base ? (secretPath ? `${base}/${secretPath}` : base) : undefined;
  return {
    enabled: env.HUB_BROWSER === "1" || env.HUB_BROWSER === "true" || Boolean(wsEndpoint),
    ...(wsEndpoint ? { wsEndpoint } : {}),
    ...(executablePath ? { executablePath } : {}),
    allowPrivate: env.HUB_BROWSER_ALLOW_PRIVATE === "1",
    noSandbox: env.HUB_BROWSER_NO_SANDBOX === "1",
  };
}

/** Why the browser cannot run here, or null when it can. */
export function browserHostProblem(config: BrowserHostConfig): string | null {
  if (!config.enabled) return "꺼져 있습니다 (HUB_BROWSER=1로 켭니다)";
  if (config.wsEndpoint && !/^wss?:\/\//i.test(config.wsEndpoint)) return "HUB_BROWSER_WS는 ws:// 또는 wss:// 주소여야 합니다";
  if (config.executablePath && !config.wsEndpoint && !existsSync(config.executablePath)) return `HUB_BROWSER_EXECUTABLE 경로에 파일이 없습니다: ${config.executablePath}`;
  return null;
}

export interface BrowserHostStatus {
  enabled: boolean;
  problem: string | null;
  tabs: number;
  hosts: number;
  allowPrivate: boolean;
  /** `remote` when a separate browser server does the work, `local` when the hub starts Chromium itself. */
  mode: "remote" | "local";
}

/** The hub as a Paseo browser host: it registers with each connected daemon and answers the browser tools agents call. */
export class BrowserHosts {
  readonly browser: HubBrowser;
  private readonly attached = new Set<string>();

  constructor(private readonly config: BrowserHostConfig, private readonly hubName = "agent-hub", browser?: HubBrowser) {
    this.browser = browser ?? new HubBrowser({ wsEndpoint: config.wsEndpoint, executablePath: config.executablePath, allowPrivate: config.allowPrivate, noSandbox: config.noSandbox });
  }

  status(): BrowserHostStatus {
    return { enabled: this.config.enabled, problem: browserHostProblem(this.config), tabs: this.browser.tabCount, hosts: this.attached.size, allowPrivate: this.config.allowPrivate, mode: this.config.wsEndpoint ? "remote" : "local" };
  }

  /** Registers on one daemon connection. Returns the function that removes it. */
  attach(hostId: string, client: Any, hostLabel = hostId): () => void {
    if (browserHostProblem(this.config)) return () => {};
    const instanceId = uuidFrom(`${this.hubName}:${hostId}`);
    const seen = new Set<string>();
    const handle = (message: Any) => {
      if (message?.type !== "browser.automation.execute.request") return;
      const id = String(message.requestId ?? "");
      if (!id || seen.has(id)) return;
      seen.add(id);
      if (seen.size > 500) seen.delete(seen.values().next().value as string);
      void this.answer(client, message, hostId);
    };
    let release: (() => Promise<unknown>) | null = null;
    let stopRaw: (() => void) | null = null;
    try {
      const subscription = client.registerBrowserHost({
        hostKind: "agent-hub",
        label: `${this.hubName} (헤드리스) · ${hostLabel}`,
        instanceId,
        supportedCommands: [...HUB_BROWSER_COMMANDS],
      });
      subscription.subscribe({ snapshot: () => {}, update: handle, error: () => {} });
      release = () => subscription.release?.();
      stopRaw = client.subscribeRawMessages?.(handle) ?? null;
    } catch {
      return () => {};
    }
    this.attached.add(hostId);
    return () => {
      this.attached.delete(hostId);
      stopRaw?.();
      void release?.().catch?.(() => {});
    };
  }

  private async answer(client: Any, request: Any, hostId: string): Promise<void> {
    const requestId = request.requestId as string;
    try {
      const { result, dialogs } = await this.browser.execute(request.command, { workspaceId: request.workspaceId, agentId: request.agentId, hostId });
      client.sendBrowserAutomationExecuteResponse({
        type: "browser.automation.execute.response",
        payload: { requestId, ok: true, result, ...(dialogs.length ? { dialogs } : {}) },
      });
    } catch (error) {
      const e = error instanceof BrowserCommandError ? error : new BrowserCommandError("browser_unknown_error", (error as Error).message);
      try {
        client.sendBrowserAutomationExecuteResponse({
          type: "browser.automation.execute.response",
          payload: { requestId, ok: false, error: { code: e.code, message: e.message || "오류", retryable: e.retryable } },
        });
      } catch {
        /* the daemon connection is gone; nothing to answer */
      }
    }
  }

  async close(): Promise<void> {
    await this.browser.close();
  }

  /** Closes an agent's tabs when it is archived, removed or closed. Returns the function that stops it. */
  follow(events: { on(event: string, fn: (payload: Any) => void): unknown; off(event: string, fn: (payload: Any) => void): unknown }): () => void {
    const gone = (agentId: unknown) => {
      if (typeof agentId === "string" && agentId) void this.browser.closeAgentTabs(agentId).catch(() => {});
    };
    const onRemoved = (p: Any) => gone(p?.agentId);
    const onAgent = (a: Any) => {
      if (a?.status === "closed" || a?.archivedAt) gone(a?.id);
    };
    events.on("agent_rm", onRemoved);
    events.on("agent", onAgent);
    return () => {
      events.off("agent_rm", onRemoved);
      events.off("agent", onAgent);
    };
  }
}

/** A stable v4-shaped UUID, so a host keeps the same identity when the hub restarts. */
function uuidFrom(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
