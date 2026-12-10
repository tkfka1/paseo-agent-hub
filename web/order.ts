import { BUCKETS, bucketOf, lastActivity, type Agent } from "./types";

/**
 * Where a card dropped at height `y` goes in a box. Above the list is first, below it is last;
 * inside it, only cards in view count (a scrolled box has cards out of sight). Returns the
 * index into `keys` with the moved card already taken out.
 */
export function dropIndex(
  cards: Array<{ key: string; top: number; bottom: number }>,
  moved: string,
  y: number,
  list: { top: number; bottom: number } | null,
): { keys: string[]; at: number } {
  const keys = cards.map((c) => c.key).filter((k) => k !== moved);
  if (!list || y < list.top) return { keys, at: 0 };
  if (y > list.bottom) return { keys, at: keys.length };
  for (const c of cards) {
    if (c.key === moved || c.bottom < list.top || c.top > list.bottom) continue;
    if (y < c.top + (c.bottom - c.top) / 2) return { keys, at: keys.indexOf(c.key) };
  }
  return { keys, at: keys.length };
}

/** 정렬: how cards are ordered inside a box. "manual" is the order set by dragging (new cards on top). */
export const CARD_SORTS = [
  ["manual", "직접 정한 순서"],
  ["recent", "최근 활동순"],
  ["name", "이름순"],
  ["status", "상태순"],
  ["created", "만든 순"],
] as const;
export type CardSort = (typeof CARD_SORTS)[number][0];

const nameOf = (a: Agent) => (a.title ?? "").trim() || "\uffff";
const byRecent = (a: Agent, b: Agent) => lastActivity(b).localeCompare(lastActivity(a));

/** A comparator for a sort other than "manual" (which needs the box's saved order). */
export function compareAgents(sort: Exclude<CardSort, "manual">): (a: Agent, b: Agent) => number {
  switch (sort) {
    case "name":
      return (a, b) => nameOf(a).localeCompare(nameOf(b), "ko") || byRecent(a, b);
    case "status":
      // 확인 필요, 오류, 실행 중, 대기: what needs a person first, newest first within each.
      return (a, b) => STATUS_RANK[bucketOf(a)] - STATUS_RANK[bucketOf(b)] || byRecent(a, b);
    case "created":
      return (a, b) => b.createdAt.localeCompare(a.createdAt);
    default:
      return byRecent;
  }
}
const STATUS_RANK: Record<(typeof BUCKETS)[number], number> = { attention: 0, error: 1, running: 2, idle: 3 };
