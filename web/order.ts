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
