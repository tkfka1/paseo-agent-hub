/**
 * The latest chat page of favorites and recently active agents, kept in the hub's memory so a chat
 * opens without a round trip to its host (0.2–0.7 s to a home PC).
 *
 * The page is served only while it is certainly current: the agent is idle and nothing about it
 * (updatedAt, last user message, preview, status) changed since the page was read. Anything else
 * reads the host as before. Paseo stays the only source; nothing is written to the database, and a
 * restart just starts with an empty cache.
 */
import type { BoardStore } from "./boards.js";
import type { HostManager } from "./hostManager.js";
import { slimEntries } from "./timeline.js";
import { toAgentView, type AgentView } from "./views.js";

type Any = Record<string, any>;
interface TimelineResponse {
  entries: Any[];
  startCursor: unknown;
  endCursor: unknown;
  hasOlder: boolean;
  hasNewer: boolean;
  agent: AgentView | null;
}

const LIMIT = 150;
/** Pages kept, and their total size in characters (≈ 2 bytes each in memory). */
const MAX_PAGES = 40;
const MAX_CHARS = 16_000_000;
/** How many agents to keep warm besides the favorites: the most recently active. */
const RECENT = 20;
/** Wait for activity to settle before reading again. */
const SETTLE_MS = 2500;
const CONCURRENCY = 2;

/** What must not have changed for a cached page to still be the agent's latest. */
export function signature(a: Pick<AgentView, "updatedAt" | "lastUserMessageAt" | "status" | "preview">): string {
  return [a.updatedAt, a.lastUserMessageAt ?? "", a.status, a.preview?.at ?? "", a.preview?.text.length ?? 0].join("|");
}

export class TimelineCache {
  private pages = new Map<string, { page: TimelineResponse; sig: string; size: number }>();
  private timers = new Map<string, NodeJS.Timeout>();
  private queue: string[] = [];
  private running = 0;
  private detach: (() => void) | null = null;
  private warmTimer: NodeJS.Timeout | null = null;
  private warmInterval: NodeJS.Timeout | null = null;
  private stopped = false;
  hits = 0;
  misses = 0;

  constructor(
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
  ) {}

  /** Reads one agent's latest page from its host (slimmed) and keeps it. */
  async read(hostId: string, agentId: string): Promise<TimelineResponse> {
    const view = this.view(hostId, agentId);
    const sigBefore = view ? signature(view) : "";
    const raw: Any = await this.manager.api(hostId).agents.ref(agentId).timeline.refetch({ direction: "before", limit: LIMIT, projection: "projected" } as any);
    const page: TimelineResponse = {
      entries: slimEntries(hostId, agentId, raw.entries),
      startCursor: raw.startCursor ?? null,
      endCursor: raw.endCursor ?? null,
      hasOlder: raw.hasOlder ?? false,
      hasNewer: raw.hasNewer ?? false,
      agent: raw.agent ? toAgentView(hostId, raw.agent) : null,
    };
    // Keep it only if the agent did not move on while we were reading.
    const after = this.view(hostId, agentId);
    if (after && signature(after) === sigBefore) this.put(`${hostId}:${agentId}`, page, sigBefore);
    return page;
  }

  /** The cached page if it is certainly current, otherwise undefined. */
  get(hostId: string, agentId: string): TimelineResponse | undefined {
    const key = `${hostId}:${agentId}`;
    const hit = this.pages.get(key);
    const view = this.view(hostId, agentId);
    if (!hit || !view || view.status === "running" || signature(view) !== hit.sig) {
      this.misses++;
      return undefined;
    }
    this.hits++;
    // Most recently used last.
    this.pages.delete(key);
    this.pages.set(key, hit);
    return hit.page;
  }

  /** Drops a page (the agent was reloaded). */
  forget(hostId: string, agentId: string): void {
    this.pages.delete(`${hostId}:${agentId}`);
  }

  stats(): { pages: number; chars: number; hits: number; misses: number } {
    let chars = 0;
    for (const p of this.pages.values()) chars += p.size;
    return { pages: this.pages.size, chars, hits: this.hits, misses: this.misses };
  }

  /** Keeps the favorites and the recently active agents warm, re-reading them when they settle. */
  start(): void {
    this.stopped = false;
    this.detach?.();
    const onAgent = (view: AgentView) => {
      if (this.stopped) return;
      const key = `${view.hostId}:${view.id}`;
      if (view.archivedAt) return void this.pages.delete(key);
      const hit = this.pages.get(key);
      if (hit && signature(view) === hit.sig) return;
      if (hit || this.wanted().has(key)) this.schedule(key, view.status === "running" ? SETTLE_MS * 4 : SETTLE_MS);
    };
    this.manager.on("agent", onAgent);
    this.detach = () => {
      if (typeof this.manager.off === "function") this.manager.off("agent", onAgent);
    };
    // Warm up once the hosts have reported their agents.
    this.warmTimer = setTimeout(() => {
      this.warmTimer = null;
      if (!this.stopped) this.warm();
    }, 15_000);
    this.warmTimer.unref();
    this.warmInterval = setInterval(() => {
      if (!this.stopped) this.warm();
    }, 10 * 60_000);
    this.warmInterval.unref();
  }

  /** Stops warming timers and pending per-agent timers during shutdown. */
  stop(): void {
    this.stopped = true;
    this.detach?.();
    this.detach = null;
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = null;
    if (this.warmInterval) clearInterval(this.warmInterval);
    this.warmInterval = null;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.queue.length = 0;
  }

  private view(hostId: string, agentId: string): AgentView | undefined {
    return this.manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
  }

  /** Favorites, then the most recently active top-level agents. */
  private wanted(): Set<string> {
    const keys = new Set(this.boards.get().favorites);
    const recent = this.manager
      .agents()
      .filter((a) => !a.archivedAt && !a.parentAgentId)
      .sort((x, y) => String(y.lastUserMessageAt ?? y.updatedAt).localeCompare(String(x.lastUserMessageAt ?? x.updatedAt)))
      .slice(0, RECENT);
    for (const a of recent) keys.add(`${a.hostId}:${a.id}`);
    return keys;
  }

  private warm(): void {
    for (const key of this.wanted()) {
      const [hostId, agentId] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      const view = this.view(hostId, agentId);
      const hit = this.pages.get(key);
      if (view && view.status !== "running" && (!hit || hit.sig !== signature(view))) this.enqueue(key);
    }
  }

  private schedule(key: string, delay: number): void {
    if (this.stopped) return;
    clearTimeout(this.timers.get(key));
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key);
        this.enqueue(key);
      }, delay).unref(),
    );
  }

  private enqueue(key: string): void {
    if (!this.queue.includes(key)) this.queue.push(key);
    this.pump();
  }

  private pump(): void {
    if (this.stopped) return;
    while (this.running < CONCURRENCY && this.queue.length) {
      const key = this.queue.shift()!;
      const i = key.indexOf(":");
      const hostId = key.slice(0, i);
      const agentId = key.slice(i + 1);
      const view = this.view(hostId, agentId);
      // A running agent changes all the time; read it once it settles.
      if (!view || view.status === "running") continue;
      this.running++;
      void this.read(hostId, agentId)
        .catch(() => undefined)
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }

  private put(key: string, page: TimelineResponse, sig: string): void {
    const size = JSON.stringify(page.entries).length;
    if (size > MAX_CHARS / 4) return; // one huge chat should not push out everything else
    this.pages.delete(key);
    this.pages.set(key, { page, sig, size });
    let total = 0;
    for (const p of this.pages.values()) total += p.size;
    for (const [k, p] of this.pages) {
      if (this.pages.size <= MAX_PAGES && total <= MAX_CHARS) break;
      this.pages.delete(k);
      total -= p.size;
    }
  }
}
