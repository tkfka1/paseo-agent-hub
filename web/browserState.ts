import { useEffect, useState } from "react";
import { api, type BrowserHostView, type BrowserTab } from "./api";

/**
 * The hub browser as every screen sees it: on or off, and its tabs. One poll is shared by all the
 * chats and panels that show it; it runs only while something is shown, faster while a panel is open.
 */
type State = { host: BrowserHostView | null; tabs: BrowserTab[] };
let state: State = { host: null, tabs: [] };
const listeners = new Set<() => void>();
let watchers = 0;
let fast = 0;
let timer: number | null = null;
let lastHost = 0;

function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const l of [...listeners]) l();
}

export async function refreshBrowser(): Promise<void> {
  if (!state.host || Date.now() - lastHost > 15_000) {
    lastHost = Date.now();
    const host = await api.browserHost().catch(() => null);
    if (host) set({ host });
  }
  const on = !!state.host?.enabled && !state.host.problem;
  if (!on) return set({ tabs: [] });
  const r = await api.browserTabs().catch(() => null);
  if (r) set({ tabs: r.tabs });
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!watchers) return;
  timer = window.setTimeout(
    () => void refreshBrowser().finally(schedule),
    document.hidden ? 30_000 : fast ? 3000 : 15_000,
  );
}

/** The hub browser; `open` asks for quick updates (a panel showing tabs is open). */
export function useHubBrowser(open = false): State & { on: boolean } {
  const [, tick] = useState(0);
  useEffect(() => {
    const l = () => tick((n) => n + 1);
    listeners.add(l);
    watchers += 1;
    if (watchers === 1) void refreshBrowser().finally(schedule);
    return () => {
      listeners.delete(l);
      watchers -= 1;
      if (!watchers && timer) (clearTimeout(timer), (timer = null));
    };
  }, []);
  useEffect(() => {
    if (!open) return;
    fast += 1;
    void refreshBrowser().finally(schedule);
    return () => {
      fast -= 1;
    };
  }, [open]);
  return { ...state, on: !!state.host?.enabled && !state.host.problem };
}
