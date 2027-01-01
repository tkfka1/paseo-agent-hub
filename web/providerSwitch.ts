import { useSyncExternalStore } from "react";

/** The AI tool a chat's next message goes to (chosen in the model menu, used by the composer). */
export interface PendingSwitch {
  provider: string;
  model?: string;
  label: string;
}

const pending = new Map<string, PendingSwitch>();
const listeners = new Set<() => void>();
const keyOf = (hostId: string, agentId: string) => `${hostId}/${agentId}`;

export function setPendingSwitch(hostId: string, agentId: string, value: PendingSwitch | null): void {
  if (value) pending.set(keyOf(hostId, agentId), value);
  else pending.delete(keyOf(hostId, agentId));
  for (const l of listeners) l();
}

export function usePendingSwitch(hostId: string, agentId: string): PendingSwitch | null {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => pending.get(keyOf(hostId, agentId)) ?? null,
  );
}
