import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

/**
 * What a page looked like when you left it, for when you come back (the list of agents, then a chat,
 * then back): where it was scrolled, and the small choices that change its height ("3개 더 보기"
 * opened, a search typed). Kept for the visit (sessionStorage), not forever: the next day starts clean.
 */
const KEY = "agent-hub:ui-memory";
const mem = new Map<string, unknown>();
try {
  for (const [k, v] of Object.entries(JSON.parse(sessionStorage.getItem(KEY) || "{}"))) mem.set(k, v);
} catch {
  /* no storage: remembered only until reload */
}
let saveTimer: ReturnType<typeof setTimeout> | undefined;
function remember(key: string, value: unknown): void {
  mem.set(key, value);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...mem].slice(-300))));
    } catch {
      /* full or unavailable */
    }
  }, 300);
}

/** useState that survives the page being left and opened again. `key` null: not remembered. */
export function useRemembered<T>(key: string | null, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => (key !== null && mem.has(key) ? (mem.get(key) as T) : initial));
  const set = useCallback(
    (next: T) => {
      setValue(next);
      if (key !== null) remember(key, next);
    },
    [key],
  );
  return [value, set];
}

/**
 * Keeps the scroll position of the page body per page. Leaving a page and coming back puts it where it
 * was, also when the page has to draw its content again first: it tries for about a second, and stops
 * the moment the user touches or scrolls. A page opened for the first time starts at the top.
 */
export function usePageScroll(pageKey: string, bodySelector = ".hk-main__body"): void {
  const current = useRef(pageKey);
  const restoring = useRef(false);
  const frame = useRef(0);
  // The position is saved as the user scrolls: not while it is being put back, and what the browser
  // does when a page's content is swapped out (it cuts the position short) is not the user's.
  useEffect(() => {
    const el = document.querySelector<HTMLElement>(bodySelector);
    if (!el) return;
    const onScroll = () => {
      if (!restoring.current) remember(`scroll:${current.current}`, Math.round(el.scrollTop));
    };
    const stop = () => {
      restoring.current = false;
      cancelAnimationFrame(frame.current);
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    for (const ev of ["touchstart", "wheel", "keydown", "pointerdown"] as const) el.addEventListener(ev, stop, { passive: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      for (const ev of ["touchstart", "wheel", "keydown", "pointerdown"] as const) el.removeEventListener(ev, stop);
    };
  }, [bodySelector]);
  useLayoutEffect(() => {
    const el = document.querySelector<HTMLElement>(bodySelector);
    if (!el) return;
    current.current = pageKey;
    const target = Number(mem.get(`scroll:${pageKey}`) ?? 0);
    cancelAnimationFrame(frame.current);
    el.scrollTop = target;
    if (target <= 0 || Math.abs(el.scrollTop - target) < 2) {
      restoring.current = false;
      return;
    }
    restoring.current = true;
    const until = performance.now() + 1200;
    const apply = () => {
      el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) < 2 || performance.now() > until) {
        restoring.current = false;
        return;
      }
      frame.current = requestAnimationFrame(apply);
    };
    frame.current = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame.current);
  }, [pageKey, bodySelector]);
}
