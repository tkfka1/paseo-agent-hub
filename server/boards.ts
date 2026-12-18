import { randomUUID } from "node:crypto";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";

/** A user-made group ("board") that agents and workspaces can be mapped into. */
export interface BoardGroup {
  id: string;
  name: string;
  color: string;
  /** Hidden from the groups view (its agents too) until shown again. */
  hidden?: boolean;
}

/**
 * Mapping keys:
 *   `${hostId}:a:${agentId}`     → one agent
 *   `${hostId}:w:${workspaceId}` → every agent in that workspace (agent mapping wins)
 */
export interface Boards {
  groups: BoardGroup[];
  assign: Record<string, string>;
  /** `${hostId}:${agentId}` → free-text memo */
  notes: Record<string, string>;
  /** Manual card order per box: group id (or "unmapped") → `${hostId}:${agentId}` keys */
  order: Record<string, string[]>;
  /** Starred agents, `${hostId}:${agentId}`, in the order they were starred */
  favorites: string[];
  /** The agent whose chat sits next to the favorites list and looks after them, `${hostId}:${agentId}` */
  controller: string | null;
  /** Every saved controller (the one shown is `controller`); each keeps acting on its own replies. */
  controllers: string[];
}

type MapTarget = { kind: "agent" | "workspace"; hostId: string; id: string };

export const COLORS = ["blue", "green", "orange", "purple", "pink", "teal", "gray"];

function targetKey(target: MapTarget): string {
  return `${target.hostId}:${target.kind === "agent" ? "a" : "w"}:${target.id}`;
}

export class BoardStore {
  private boards: Boards = { groups: [], assign: {}, notes: {}, order: {}, favorites: [], controller: null, controllers: [] };
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly storage: Storage,
    private readonly gate: RestoreGate = new RestoreGate(),
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

  async load(): Promise<Boards> {
    const parsed = (await this.storage.get<Partial<Boards>>("boards")) ?? {};
    this.boards = {
      groups: parsed.groups ?? [],
      assign: parsed.assign ?? {},
      notes: parsed.notes ?? {},
      order: parsed.order ?? {},
      favorites: parsed.favorites ?? [],
      controller: parsed.controller ?? null,
      controllers: parsed.controllers ?? (parsed.controller ? [parsed.controller] : []),
    };
    return this.get();
  }

  get(): Boards {
    return {
      groups: this.boards.groups.map((g) => ({ ...g })),
      assign: { ...this.boards.assign },
      notes: { ...this.boards.notes },
      order: Object.fromEntries(Object.entries(this.boards.order).map(([k, v]) => [k, [...v]])),
      favorites: [...this.boards.favorites],
      controller: this.boards.controller,
      controllers: [...this.boards.controllers],
    };
  }

  private find(id: string): BoardGroup {
    const group = this.boards.groups.find((g) => g.id === id);
    if (!group) throw Object.assign(new Error("그룹을 찾을 수 없습니다."), { statusCode: 404 });
    return group;
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.run(() => {
      const operation = this.queue.then(async () => {
        const before = structuredClone(this.boards);
        try {
          return await fn();
        } catch (error) {
          // Non-committed storage failures reject after save(); restore memory so a later write cannot
          // commit the failed mutation. Committed errors resolve save() and keep the new state.
          this.boards = before;
          throw error;
        }
      });
      this.queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
  }

  addGroup(name: string, color?: string): Promise<BoardGroup> {
    return this.mutate(async () => {
      const group: BoardGroup = {
        id: `g_${randomUUID().slice(0, 8)}`,
        name: name.trim() || "새 그룹",
        color: color && COLORS.includes(color) ? color : COLORS[this.boards.groups.length % COLORS.length],
      };
      this.boards.groups.push(group);
      await this.save();
      return group;
    });
  }

  updateGroup(id: string, patch: { name?: string; color?: string; hidden?: boolean }): Promise<void> {
    return this.mutate(async () => {
      const group = this.find(id);
      if (patch.name !== undefined) group.name = patch.name.trim() || group.name;
      if (patch.color !== undefined && COLORS.includes(patch.color)) group.color = patch.color;
      if (patch.hidden !== undefined) {
        if (patch.hidden) group.hidden = true;
        else delete group.hidden;
      }
      await this.save();
    });
  }

  removeGroup(id: string): Promise<void> {
    return this.mutate(async () => {
      this.find(id);
      this.boards.groups = this.boards.groups.filter((g) => g.id !== id);
      delete this.boards.order[id];
      for (const [key, groupId] of Object.entries(this.boards.assign)) if (groupId === id) delete this.boards.assign[key];
      await this.save();
    });
  }

  reorder(ids: string[]): Promise<void> {
    return this.mutate(async () => {
      const byId = new Map(this.boards.groups.map((g) => [g.id, g]));
      const ordered = ids.map((id) => byId.get(id)).filter((g): g is BoardGroup => Boolean(g));
      const rest = this.boards.groups.filter((g) => !ids.includes(g.id));
      this.boards.groups = [...ordered, ...rest];
      await this.save();
    });
  }

  assign(target: MapTarget, groupId: string | null): Promise<void> {
    return this.mutate(async () => {
      const key = targetKey(target);
      if (groupId === null) delete this.boards.assign[key];
      else {
        this.find(groupId);
        this.boards.assign[key] = groupId;
      }
      await this.save();
    });
  }

  /** Sets (or with an empty list clears) the manual card order of one box. */
  setOrder(box: string, keys: string[]): Promise<void> {
    return this.mutate(async () => {
      if (box !== "unmapped") this.find(box);
      const unique = [...new Set(keys)].slice(0, 1000);
      if (unique.length) this.boards.order[box] = unique;
      else delete this.boards.order[box];
      await this.save();
    });
  }

  setNote(hostId: string, agentId: string, text: string): Promise<void> {
    return this.mutate(async () => {
      const key = `${hostId}:${agentId}`;
      const clean = text.replace(/\r\n/g, "\n").trim();
      if (clean) this.boards.notes[key] = clean;
      else delete this.boards.notes[key];
      await this.save();
    });
  }

  setFavorite(hostId: string, agentId: string, on: boolean): Promise<void> {
    return this.mutate(async () => {
      const key = `${hostId}:${agentId}`;
      const list = this.boards.favorites.filter((k) => k !== key);
      this.boards.favorites = on ? [...list, key].slice(-200) : list;
      await this.save();
    });
  }

  /** New order for the starred agents; keys not already starred are ignored, missing ones keep their place at the end. */
  orderFavorites(keys: string[]): Promise<void> {
    return this.mutate(async () => {
      const have = new Set(this.boards.favorites);
      const ordered = [...new Set(keys)].filter((k) => have.has(k));
      this.boards.favorites = [...ordered, ...this.boards.favorites.filter((k) => !ordered.includes(k))];
      await this.save();
    });
  }

  /** Shows `key` as the controller, adding it to the saved ones. */
  setController(key: string | null): Promise<void> {
    return this.mutate(async () => {
      this.boards.controller = key;
      if (key && !this.boards.controllers.includes(key)) this.boards.controllers.push(key);
      await this.save();
    });
  }

  /** Takes a controller off the list (the agent itself stays); the next one is shown. */
  removeController(key: string): Promise<void> {
    return this.mutate(async () => {
      this.boards.controllers = this.boards.controllers.filter((k) => k !== key);
      if (this.boards.controller === key) this.boards.controller = this.boards.controllers[0] ?? null;
      await this.save();
    });
  }

  /** Drops mappings for a removed host. */
  forgetHost(hostId: string): Promise<void> {
    return this.mutate(async () => {
      for (const key of Object.keys(this.boards.assign)) if (key.startsWith(`${hostId}:`)) delete this.boards.assign[key];
      for (const key of Object.keys(this.boards.notes)) if (key.startsWith(`${hostId}:`)) delete this.boards.notes[key];
      this.boards.favorites = this.boards.favorites.filter((k) => !k.startsWith(`${hostId}:`));
      this.boards.controllers = this.boards.controllers.filter((k) => !k.startsWith(`${hostId}:`));
      if (this.boards.controller?.startsWith(`${hostId}:`)) this.boards.controller = this.boards.controllers[0] ?? null;
      for (const [box, keys] of Object.entries(this.boards.order)) this.boards.order[box] = keys.filter((k) => !k.startsWith(`${hostId}:`));
      await this.save();
    });
  }

  private async save(): Promise<void> {
    await commitStorageWrite("boards write", () => this.storage.set("boards", this.boards), this.warn);
  }
}
