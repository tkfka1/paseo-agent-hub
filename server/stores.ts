// Small persisted stores the host connections use (saved through HostManager events).

/** Messages the hub holds back to hand over one turn at a time; persisted by the caller. */
/** How long each agent's last turn took, kept across restarts (storage key `turns`). */
export class TurnStore {
  private items: Record<string, { startedAt: string; endedAt: string }> = {};
  constructor(private readonly save: (items: TurnStore["items"]) => void) {}
  load(items: TurnStore["items"] | undefined): TurnStore["items"] {
    this.items = items ?? {};
    return this.items;
  }
  get(hostId: string, agentId: string): { startedAt: string; endedAt: string } | null {
    return this.items[`${hostId}:${agentId}`] ?? null;
  }
  set(hostId: string, agentId: string, turn: { startedAt: string; endedAt: string }): void {
    if (!(Date.parse(turn.endedAt) >= Date.parse(turn.startedAt))) return;
    this.items[`${hostId}:${agentId}`] = turn;
    // Keep the newest 1000.
    const keys = Object.keys(this.items);
    if (keys.length > 1000)
      for (const k of keys.sort((a, b) => this.items[a].endedAt.localeCompare(this.items[b].endedAt)).slice(0, keys.length - 1000)) delete this.items[k];
    this.save(this.items);
  }
  forgetHost(hostId: string): void {
    for (const k of Object.keys(this.items)) if (k.startsWith(`${hostId}:`)) delete this.items[k];
    this.save(this.items);
  }
}

/** A file the user attached (uploaded to the agent's host): Paseo's `uploaded_file` attachment. */
export type UploadedFile = { type: "uploaded_file"; id: string; fileName: string; mimeType: string; size: number; path: string };
/** Provenance of a Paseo-queued message; user messages are sent as plain user sends. */
export type QueuedMessageSender =
  | { kind: "user" }
  | { kind: "agent_message"; agentId: string; serverId?: string; title?: string }
  | { kind: "agent_notification"; agentId: string; serverId?: string; title?: string; event: "finished" | "closed" | "errored" | "permission-required" }
  | { kind: "change_request_update"; url: string };
/** A queued provider/model/mode switch carried by a Paseo-queued item. */
export type QueuedProviderSwitch = {
  provider: string;
  model?: string | null;
  modeId?: string | null;
  thinkingOptionId?: string | null;
  providerOptions?: Record<string, unknown>;
};
/** Pictures, files and queued-message metadata of a held message, handed to Paseo with it. */
export type HeldImages = {
  images?: Array<{ data: string; mimeType: string }>;
  files?: UploadedFile[];
  /** Attachments preserved from a Paseo-queued message (uploaded_file and other queue attachment kinds). */
  attachments?: unknown[];
  sender?: QueuedMessageSender;
  providerSwitch?: QueuedProviderSwitch;
  messageId: string;
};
type HeldItem = { id: string; text: string; at: string } & Partial<HeldImages>;

/** The Paseo send options for pictures and files (used for sending now and for sending a held message). */
export function attachmentOptions(attached: Partial<HeldImages> | undefined): { images?: HeldImages["images"]; attachments?: unknown[]; messageId?: string } {
  if (!attached) return {};
  const attachments = [...(attached.files ?? []), ...(attached.attachments ?? [])];
  if (!attached.images?.length && !attachments.length) return {};
  return {
    ...(attached.messageId ? { messageId: attached.messageId } : {}),
    ...(attached.images?.length ? { images: attached.images } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

export class HeldStore {
  private items: Record<string, HeldItem[]> = {};
  constructor(private readonly save: (items: HeldStore["items"]) => void) {}
  load(items: HeldStore["items"] | undefined): HeldStore["items"] {
    this.items = items ?? {};
    return this.items;
  }
  private key = (hostId: string, agentId: string) => `${hostId}:${agentId}`;
  list(hostId: string, agentId: string) {
    return this.items[this.key(hostId, agentId)] ?? [];
  }
  private item(text: string, attached?: HeldImages): HeldItem {
    const kept =
      attached?.images?.length || attached?.files?.length || attached?.attachments?.length || attached?.sender || attached?.providerSwitch || attached?.messageId
        ? attached
        : undefined;
    return { id: `h_${Math.random().toString(36).slice(2, 10)}`, text, at: new Date().toISOString(), ...(kept ?? {}) };
  }
  add(hostId: string, agentId: string, text: string, attached?: HeldImages): void {
    const k = this.key(hostId, agentId);
    (this.items[k] ??= []).push(this.item(text, attached));
    this.save(this.items);
  }
  /** Puts a message at the front, used to restore a Paseo queue suffix in front of existing held messages. */
  prepend(hostId: string, agentId: string, text: string, attached?: HeldImages): void {
    const k = this.key(hostId, agentId);
    (this.items[k] ??= []).unshift(this.item(text, attached));
    this.save(this.items);
  }
  remove(hostId: string, agentId: string, id: string): boolean {
    const k = this.key(hostId, agentId);
    const before = this.items[k]?.length ?? 0;
    this.items[k] = (this.items[k] ?? []).filter((q) => q.id !== id);
    if (!this.items[k].length) delete this.items[k];
    const changed = (this.items[k]?.length ?? 0) !== before;
    if (changed) this.save(this.items);
    return changed;
  }
  edit(hostId: string, agentId: string, id: string, text: string): boolean {
    const item = this.items[this.key(hostId, agentId)]?.find((q) => q.id === id);
    if (!item) return false;
    item.text = text;
    this.save(this.items);
    return true;
  }
  forgetHost(hostId: string): void {
    for (const k of Object.keys(this.items)) if (k.startsWith(`${hostId}:`)) delete this.items[k];
    this.save(this.items);
  }
}
