import { useSyncExternalStore } from "react";

/** Multi-select for cards: a select mode plus a set of `${hostId}:${agentId}` keys. */
type State = { active: boolean; keys: ReadonlySet<string> };
let state: State = { active: false, keys: new Set() };
const listeners = new Set<() => void>();
const set = (next: State) => {
  state = next;
  listeners.forEach((l) => l());
};

export const selection = {
  toggleMode: () => set({ active: !state.active, keys: new Set() }),
  clear: () => set({ active: false, keys: new Set() }),
  toggle: (key: string) => {
    const keys = new Set(state.keys);
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    set({ active: true, keys });
  },
};

export function useSelection(): State {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => state,
  );
}

export const getSelection = (): State => state;
