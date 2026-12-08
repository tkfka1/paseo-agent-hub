import { api } from "./api";
import type { Cursor, TimelinePage } from "./types";

/**
 * Recently opened chats, kept in memory so opening one again shows at once (then refreshes), and
 * so hovering a card can load its chat before the click.
 */
export interface CachedTimeline {
  page: TimelinePage;
  /** Older pages the reader loaded are not kept; this is the latest page only. */
  at: number;
}
const cache = new Map<string, CachedTimeline>();
const inflight = new Map<string, Promise<TimelinePage>>();
const MAX = 30;
const key = (hostId: string, agentId: string) => `${hostId}:${agentId}`;

export function cachedTimeline(hostId: string, agentId: string): CachedTimeline | undefined {
  return cache.get(key(hostId, agentId));
}

export function storeTimeline(hostId: string, agentId: string, page: TimelinePage): void {
  const k = key(hostId, agentId);
  cache.delete(k);
  cache.set(k, { page, at: Date.now() });
  while (cache.size > MAX) cache.delete(cache.keys().next().value as string);
}

/** The latest page; shares a request already on its way (from a hover, say). */
export function loadTimeline(hostId: string, agentId: string, fresh = false): Promise<TimelinePage> {
  const k = key(hostId, agentId);
  let p = fresh ? undefined : inflight.get(k);
  if (!p) {
    p = api
      .timeline(hostId, agentId, undefined, fresh)
      .then((page) => (storeTimeline(hostId, agentId, page), page))
      .finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

/** Hovering an agent: start loading its chat unless a fresh copy is here already. */
export function prefetchTimeline(hostId: string, agentId: string): void {
  const hit = cache.get(key(hostId, agentId));
  if (hit && Date.now() - hit.at < 15_000) return;
  void loadTimeline(hostId, agentId).catch(() => {});
}

export type { Cursor };
