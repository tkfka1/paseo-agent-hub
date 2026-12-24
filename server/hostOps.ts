/**
 * Read-mostly calls on a host's daemon (versions, updates, files, usage, a probe terminal), split out of
 * HostConnection. Each takes the connection's `HostRef`; the connection keeps one-line methods that call these.
 */
import type { PaseoApi } from "@getpaseo/client";
import type { HostRef, SubagentRaw, TimelinePage, UpdateCheck } from "./paseoShapes.js";

/** A file that is gone (deleted, or its folder removed) is a 404 for the browser, not a hub error. */
export function notFound(e: unknown): unknown {
  return /ENOENT|not found|no such file/i.test(String((e as Error)?.message)) ? Object.assign(new Error("파일이 없습니다"), { statusCode: 404 }) : e;
}

export const notConnected = () => Object.assign(new Error("Host is not connected"), { statusCode: 503 });

/** The last `limit` timeline items of an agent, as the hub reads them. */
export const tailOf = (api: PaseoApi, agentId: string, limit: number): Promise<TimelinePage> =>
  api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, projection: "projected" } as never) as unknown as Promise<TimelinePage>;

export async function daemonInfo(h: HostRef): Promise<unknown> {
  const status = await h.raw.getDaemonStatus();
  const providers = await Promise.all(
    (status?.providers ?? []).map(async (p) => {
      if (!p.available) return { provider: p.provider, available: false, version: null, canUpdate: false };
      try {
        const r = await h.raw.inspectProviderInstallation(p.provider);
        return { provider: p.provider, available: true, version: r?.installation?.inspection?.version ?? null, canUpdate: Boolean(r?.installation?.canUpdate) };
      } catch {
        return { provider: p.provider, available: true, version: null, canUpdate: false };
      }
    }),
  );
  return {
    version: status?.version ?? null,
    startedAt: status?.startedAt ?? null,
    relay: Boolean(status?.relay?.enabled),
    tailscale: status?.tailscale?.state ?? null,
    providers,
  };
}

/** Maintenance calls on the daemon. Each one is a deliberate user action from the Hosts page. */
export async function maintain(h: HostRef, action: "check" | "update-provider" | "update-daemon" | "restart", provider?: string): Promise<UpdateCheck | unknown | null> {
  if (action === "check") return (await h.raw.checkProviderUpdates(provider))?.updateCheck ?? null;
  if (action === "update-provider") return h.raw.updateProvider(provider);
  if (action === "update-daemon") return h.raw.updateDaemon();
  return h.raw.restartServer("Requested from the agent hub");
}

/** On/off switches a new agent of this provider would offer (for example ACP "auto_accept"). */
export async function providerToggles(h: HostRef, provider: string, cwd: string): Promise<Array<{ key: string; label: string; description: string | null }>> {
  const r = await h.raw.listProviderControls({ provider, cwd });
  const out: Array<{ key: string; label: string; description: string | null }> = [];
  for (const c of r?.controls ?? []) if (c?.type === "toggle" && typeof c.key === "string") out.push({ key: c.key, label: c.label ?? c.key, description: c.description ?? null });
  return out;
}

/**
 * Provider plan limits from the daemon's usage reports (one per signed-in account), including the
 * ones that have no numbers and why. Older daemons only have the legacy list.
 */
export async function providerUsage(h: HostRef, force: boolean): Promise<unknown> {
  const c = h.raw;
  if (typeof c.listUsageReports !== "function") return (await c.listProviderUsage())?.providers ?? [];
  const r = await c.listUsageReports({ forceRefresh: force });
  return (r?.reports ?? []).map((rep) => {
    const body = rep.report ?? {};
    const account = rep.account?.label ? ` (${rep.account.label})` : "";
    return {
      providerId: rep.sourceId,
      displayName: `${rep.sourceLabel ?? rep.sourceId}${account}`,
      status: body.status ?? "unknown",
      planLabel: body.planLabel ?? null,
      windows: body.windows ?? rep.lastSuccessful?.report?.windows ?? [],
      balances: body.balances ?? rep.lastSuccessful?.report?.balances ?? [],
      details: body.details ?? [],
      error:
        body.status === "available"
          ? null
          : body.status === "unavailable"
            ? body.problem?.kind === "expired"
              ? "로그인 만료"
              : body.problem?.kind === "no_quota"
                ? `한도 정보 없음${body.problem.detail ? ` (${body.problem.detail})` : ""}`
                : "조회 거부됨"
            : body.status === "not_fetched"
              ? "아직 조회 안 됨"
              : (body.error ?? "조회 실패"),
      fetchedAt: rep.successfulAt ?? rep.fetchedAt ?? null,
    };
  });
}

/**
 * Files in the agent's working folder. Paths are relative to it; the daemon refuses anything
 * outside it, so the hub never chooses the root itself.
 */
export async function listFiles(h: HostRef, agentId: string, path: string): Promise<unknown> {
  const cwd = h.agents.get(agentId)?.cwd;
  if (!cwd) throw Object.assign(new Error("Unknown agent"), { statusCode: 404 });
  const dir = await h.raw.listDirectory(cwd, path || ".");
  return { root: cwd, path: dir?.path ?? path, entries: dir?.entries ?? [] };
}

export async function readAgentFile(h: HostRef, agentId: string, path: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string; size: number; kind: string }> {
  const cwd = h.agents.get(agentId)?.cwd;
  if (!cwd) throw Object.assign(new Error("Unknown agent"), { statusCode: 404 });
  const f = await h.raw.readFile(cwd, path, undefined, maxBytes, 30_000).catch((e: Error) => {
    throw notFound(e);
  });
  return { bytes: f.bytes, mime: f.mime ?? "application/octet-stream", size: f.size ?? f.bytes?.length ?? 0, kind: f.kind ?? "binary" };
}

/**
 * Reads an image the user attached to a message. Only paths that appear as images in this
 * agent's own timeline are served, so this cannot be used to read other files on the host.
 */
export async function readImage(h: HostRef, api: PaseoApi, agentId: string, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const page = await tailOf(api, agentId, 500);
  const known = (page.entries ?? []).some(
    (e) =>
      (e.item?.type === "user_message" && (e.item.images ?? []).some((img) => img?.path === path)) ||
      // A picture the agent put in its own reply, saved outside its working folder (Codex uses /mnt/data).
      (e.item?.type === "assistant_message" && replyImagePath(path) && String(e.item.text ?? "").includes(path)) ||
      // An image a read tool of this agent opened.
      (e.item?.type === "tool_call" && replyImagePath(path) && (e.item as { detail?: { type?: string; filePath?: string } }).detail?.type === "read" && (e.item as { detail?: { filePath?: string } }).detail?.filePath === path),
  );
  if (!known) throw Object.assign(new Error("Not an image of this agent"), { statusCode: 404 });
  const dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || "/";
  // A picture that has since been deleted (or a folder that is gone) is "not found", not a hub error.
  const file = await h.raw.readFile(dir, path, undefined, 20_000_000, 20_000).catch((e: Error) => {
    throw notFound(e);
  });
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.mime ?? "")) throw Object.assign(new Error("Not an image"), { statusCode: 415 });
  return { bytes: file.bytes, mime: file.mime as string };
}

const MEDIA_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", webm: "video/webm", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg", flac: "audio/flac" };
/** The kind of picture, video or sound a path names by its extension, or null. */
export function mediaMime(path: string): string | null {
  return MEDIA_MIME[path.split(".").pop()?.toLowerCase() ?? ""] ?? null;
}

/**
 * A picture or video for the chat: inside the agent's working folder (relative, or absolute inside
 * it), or outside it when this agent's own reply (or one of its read tools) names that exact path.
 * Only image and video files are served; the type comes from the extension, never from the file.
 */
export async function readMedia(h: HostRef, api: PaseoApi, agentId: string, path: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const mime = mediaMime(path);
  if (!mime || path.split(/[\\/]/).includes("..")) throw Object.assign(new Error("Not a picture or video"), { statusCode: 415 });
  const cwd = h.agents.get(agentId)?.cwd;
  if (!cwd) throw Object.assign(new Error("Unknown agent"), { statusCode: 404 });
  const absolute = /^([a-zA-Z]:)?[\\/]/.test(path);
  const root = cwd.replace(/[\\/]+$/, "");
  const inside = !absolute || path.replace(/\\/g, "/").toLowerCase().startsWith(`${root.replace(/\\/g, "/").toLowerCase()}/`);
  let dir = cwd;
  let file = absolute && inside ? path.slice(root.length + 1) : path;
  if (!inside) {
    const page = await tailOf(api, agentId, 500);
    const named = (page.entries ?? []).some(
      (e) =>
        (e.item?.type === "assistant_message" && String(e.item.text ?? "").includes(path)) ||
        (e.item?.type === "tool_call" && (e.item as { detail?: { type?: string; filePath?: string } }).detail?.filePath === path),
    );
    if (!named) throw Object.assign(new Error("Not named by this agent"), { statusCode: 404 });
    dir = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1) || "/";
    file = path;
  }
  const f = await h.raw.readFile(dir, file, undefined, 80_000_000, 30_000).catch((e: Error) => {
    throw notFound(e);
  });
  return { bytes: f.bytes, mime };
}

/** An absolute image path, without "..": the only kind a reply's picture may be read from outside the folder. */
export function replyImagePath(path: string): boolean {
  return /^([a-zA-Z]:)?[\\/]/.test(path) && !path.split(/[\\/]/).includes("..") && /\.(png|jpe?g|gif|webp)$/i.test(path);
}

/** Counts from the last 500 timeline items. */
export async function agentStats(api: PaseoApi, agentId: string): Promise<{ messages: number; replies: number; tools: number; since: string | null; partial: boolean }> {
  const page = await tailOf(api, agentId, 500);
  const entries = page.entries ?? [];
  const count = (type: string) => entries.filter((e) => e.item?.type === type).length;
  return { messages: count("user_message"), replies: count("assistant_message"), tools: count("tool_call"), since: entries[0]?.timestamp ?? null, partial: Boolean(page.hasOlder) };
}

/**
 * Tells the host's Paseo about a provider it does not have in its configuration (a wrapper such as
 * mCodex); nothing happens when it already knows it. Returns whether it was added.
 */
export async function ensureProviderConfig(h: HostRef, id: string, config: Record<string, unknown>): Promise<boolean> {
  const have = (await h.raw.getDaemonConfig())?.config?.providers ?? {};
  if (id in have) return false;
  await h.raw.patchDaemonConfig({ providers: { [id]: config } });
  return true;
}

/**
 * Opens a throwaway Paseo terminal on the host that runs `command`. Paseo needs a workspace for a
 * terminal, but the folder can be anything that exists: a workspace's own folder may be gone, so
 * use /tmp, or on Windows the folder of the most recently active agent.
 */
async function openTerminal(h: HostRef, name: string, command: string, args: string[]): Promise<string> {
  const recent = [...h.agents.values()]
    .filter((a) => a.cwd && !a.archivedAt && a.workspaceId && h.workspaces.has(a.workspaceId))
    .sort((x, y) => String(y.updatedAt ?? "").localeCompare(String(x.updatedAt ?? "")))[0];
  const ws = (recent?.workspaceId ? h.workspaces.get(recent.workspaceId) : null) ?? [...h.workspaces.values()].find((w) => w.directory) ?? null;
  if (!ws) throw new Error("이 호스트에 워크스페이스가 없어 실행할 수 없습니다.");
  const cwd = h.isWindows ? (recent?.cwd ?? ws.directory) : "/tmp";
  const r = await h.raw.createTerminal(cwd, name, undefined, { workspaceId: ws.id, command, args, size: { rows: 60, cols: 400 } });
  const id = r?.terminal?.id;
  if (!id) throw new Error(r?.error || "터미널을 열지 못했습니다.");
  return id;
}

/**
 * Runs a short read-only command on the host in a throwaway Paseo terminal and returns what it printed.
 * The command prints `done` when finished, then sleeps so the output can be captured; the terminal is killed after.
 */
export async function runProbe(h: HostRef, command: string, args: string[], done: string, timeoutMs: number): Promise<string> {
  const id = await openTerminal(h, "agent-hub usage", command, args);
  try {
    const until = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((res) => setTimeout(res, 1500));
      const cap = await h.raw.captureTerminal(id, { start: 0, stripAnsi: true });
      const text = (cap?.lines ?? []).join("\n");
      if (text.includes(done)) return text;
      if (Date.now() > until) throw new Error("조회 시간이 초과됐습니다.");
    }
  } finally {
    await h.raw.killTerminal(id).catch(() => {});
  }
}

/**
 * Runs a script on the host in a throwaway terminal, handing back what it printed as it goes, and
 * its exit code. The script is the hub's own (server/tools.ts), never typed by anyone. `marker` is
 * a word the script's end prints with the exit code, so the end is known; the terminal then waits so
 * the output can still be read.
 */
export async function runScript(h: HostRef, script: string, options: { marker: string; timeoutMs: number; onOutput: (text: string) => void; pollMs?: number; signal?: AbortSignal; onTerminal?: (terminalId: string) => void }): Promise<{ code: number | null; output: string; aborted?: boolean }> {
  const { marker } = options;
  const [command, args] = h.isWindows
    ? ["powershell.exe", ["-NoLogo", "-NoProfile", "-Command", `${script}; Write-Output "${marker}:$LASTEXITCODE"; Start-Sleep 300`]]
    : ["sh", ["-lc", `${script}\necho "${marker}:$?"\nsleep 300`]];
  const id = await openTerminal(h, "agent-hub install", command, args);
  options.onTerminal?.(id);
  const end = new RegExp(`${marker}:(-?\\d+)`);
  try {
    const until = Date.now() + options.timeoutMs;
    for (;;) {
      await new Promise((res) => setTimeout(res, options.pollMs ?? 1500));
      if (options.signal?.aborted) return { code: null, output: "", aborted: true };
      const cap = await h.raw.captureTerminal(id, { start: 0, stripAnsi: true });
      const text = (cap?.lines ?? []).join("\n");
      const m = text.match(end);
      const shown = text.replace(new RegExp(`.*${marker}.*`, "g"), "").trimEnd();
      options.onOutput(shown);
      if (m) return { code: Number(m[1]), output: shown };
      if (options.signal?.aborted) return { code: null, output: shown, aborted: true };
      if (Date.now() > until) return { code: null, output: shown };
    }
  } finally {
    await h.raw.killTerminal(id).catch(() => {});
  }
}

/**
 * The host's own updater for a provider (Paseo starts it and it runs in the background): starts it,
 * then follows it until it settles. Throws with the updater's message when it failed.
 */
export async function updateProviderAndWait(h: HostRef, provider: string, options: { timeoutMs: number; onOutput: (text: string) => void; pollMs?: number }): Promise<string> {
  const started = await h.raw.updateProvider(provider);
  if (started?.error) throw new Error(started.error);
  const until = Date.now() + options.timeoutMs;
  for (;;) {
    await new Promise((res) => setTimeout(res, options.pollMs ?? 1500));
    const sub = h.raw.observeProviderUpdates(provider);
    const snap = await sub.ready.finally(() => void sub.release().catch(() => {}));
    const update = snap.update;
    if (update) {
      options.onOutput(update.output.map((o) => o.text).join(""));
      if (update.operation.status === "succeeded") return update.operation.message ?? "";
      if (update.operation.status === "failed") throw new Error(update.operation.message || "업데이트하지 못했습니다.");
    }
    if (Date.now() > until) throw new Error("업데이트가 너무 오래 걸립니다. 호스트에서 계속 진행 중일 수 있습니다.");
  }
}

/** Subagents a provider started inside this agent (Claude's Task tool and the like), newest first. */
export async function listSubagents(h: HostRef, agentId: string): Promise<Array<Omit<SubagentRaw, "cwd">>> {
  const r = await h.raw.listProviderSubagents(agentId);
  return [...(r?.subagents ?? [])]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(({ id, parentSubagentId, provider, title, description, subtitle, status, createdAt, updatedAt }) => ({ id, parentSubagentId: parentSubagentId ?? null, provider, title, description, subtitle: subtitle ?? null, status, createdAt, updatedAt }));
}

/** The last items of one subagent's conversation, shaped like an agent timeline page. */
export async function subagentTimeline(h: HostRef, agentId: string, subagentId: string, limit: number): Promise<{ entries: Array<{ item: unknown; timestamp: string; seq: number }>; hasOlder: boolean; error: string | null }> {
  const r = await h.raw.fetchProviderSubagentTimeline(agentId, subagentId, { direction: "tail", limit });
  return { entries: r?.rows ?? [], hasOlder: Boolean(r?.hasOlder), error: r?.error ?? null };
}
