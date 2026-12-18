import { RestoreGate } from "./restoreGate.js";
import type { Storage } from "./storage.js";

/** What the conversation view shows for a file attached to a message: its name, size and kind. */
export type AttachedFile = { fileName: string; size: number; mimeType: string };

/**
 * What the hub sent with a message, keyed by message id: small previews of pictures and the names of
 * files. Paseo does not record either in the timeline, so without this an attachment would vanish
 * from the conversation view after it was sent.
 */
export class ThumbStore {
  private index: string[] = [];
  constructor(
    private readonly storage: Storage,
    private readonly max = 300,
    private readonly gate: RestoreGate = new RestoreGate(),
  ) {}

  async load(): Promise<void> {
    this.index = (await this.storage.get<string[]>("thumbs-index")) ?? [];
  }

  /** Marks a message as the newest; the oldest ones beyond `max` are forgotten with everything kept for them. */
  private async touch(messageId: string): Promise<void> {
    this.index = [...this.index.filter((id) => id !== messageId), messageId];
    const drop = this.index.slice(0, Math.max(0, this.index.length - this.max));
    this.index = this.index.slice(drop.length);
    for (const id of drop) {
      await this.storage.set(`thumb-${id}`, null);
      await this.storage.set(`files-${id}`, null);
    }
    await this.storage.set("thumbs-index", this.index);
  }

  put(messageId: string, thumbs: string[]): Promise<void> {
    return this.gate.run(async () => {
      await this.storage.set(`thumb-${messageId}`, thumbs);
      await this.touch(messageId);
    });
  }

  putFiles(messageId: string, files: AttachedFile[]): Promise<void> {
    return this.gate.run(async () => {
      await this.storage.set(`files-${messageId}`, files);
      await this.touch(messageId);
    });
  }

  async get(ids: string[]): Promise<Record<string, string[]>> {
    const known = new Set(this.index);
    const out: Record<string, string[]> = {};
    for (const id of ids.filter((i) => known.has(i)).slice(0, 100)) {
      const value = await this.storage.get<string[] | null>(`thumb-${id}`);
      if (value?.length) out[id] = value;
    }
    return out;
  }

  async getFiles(ids: string[]): Promise<Record<string, AttachedFile[]>> {
    const known = new Set(this.index);
    const out: Record<string, AttachedFile[]> = {};
    for (const id of ids.filter((i) => known.has(i)).slice(0, 100)) {
      const value = await this.storage.get<AttachedFile[] | null>(`files-${id}`);
      if (value?.length) out[id] = value;
    }
    return out;
  }
}
