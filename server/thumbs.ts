import type { Storage } from "./storage.js";

/**
 * Small previews of images the hub sent, keyed by message id. Paseo does not record inline images
 * in the timeline, so without this a sent image would vanish from the conversation view.
 */
export class ThumbStore {
  private index: string[] = [];
  constructor(
    private readonly storage: Storage,
    private readonly max = 300,
  ) {}

  async load(): Promise<void> {
    this.index = (await this.storage.get<string[]>("thumbs-index")) ?? [];
  }

  async put(messageId: string, thumbs: string[]): Promise<void> {
    await this.storage.set(`thumb-${messageId}`, thumbs);
    this.index = [...this.index.filter((id) => id !== messageId), messageId];
    const drop = this.index.slice(0, Math.max(0, this.index.length - this.max));
    this.index = this.index.slice(drop.length);
    for (const id of drop) await this.storage.set(`thumb-${id}`, null);
    await this.storage.set("thumbs-index", this.index);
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
}
