import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/** A user-made group ("board") that agents and workspaces can be mapped into. */
export interface BoardGroup {
  id: string;
  name: string;
  color: string;
}

/**
 * Mapping keys:
 *   `${hostId}:a:${agentId}`     → one agent
 *   `${hostId}:w:${workspaceId}` → every agent in that workspace (agent mapping wins)
 */
export interface Boards {
  groups: BoardGroup[];
  assign: Record<string, string>;
}

export type MapTarget = { kind: "agent" | "workspace"; hostId: string; id: string };

export const COLORS = ["blue", "green", "orange", "purple", "pink", "teal", "gray"];

export function targetKey(target: MapTarget): string {
  return `${target.hostId}:${target.kind === "agent" ? "a" : "w"}:${target.id}`;
}

export class BoardStore {
  private boards: Boards = { groups: [], assign: {} };
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "boards.json");
  }

  async load(): Promise<Boards> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<Boards>;
      this.boards = { groups: parsed.groups ?? [], assign: parsed.assign ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return this.get();
  }

  get(): Boards {
    return { groups: this.boards.groups.map((g) => ({ ...g })), assign: { ...this.boards.assign } };
  }

  private find(id: string): BoardGroup {
    const group = this.boards.groups.find((g) => g.id === id);
    if (!group) throw Object.assign(new Error("그룹을 찾을 수 없습니다."), { statusCode: 404 });
    return group;
  }

  async addGroup(name: string, color?: string): Promise<BoardGroup> {
    const group: BoardGroup = {
      id: `g_${randomUUID().slice(0, 8)}`,
      name: name.trim() || "새 그룹",
      color: color && COLORS.includes(color) ? color : COLORS[this.boards.groups.length % COLORS.length],
    };
    this.boards.groups.push(group);
    await this.save();
    return group;
  }

  async updateGroup(id: string, patch: { name?: string; color?: string }): Promise<void> {
    const group = this.find(id);
    if (patch.name !== undefined) group.name = patch.name.trim() || group.name;
    if (patch.color !== undefined && COLORS.includes(patch.color)) group.color = patch.color;
    await this.save();
  }

  async removeGroup(id: string): Promise<void> {
    this.find(id);
    this.boards.groups = this.boards.groups.filter((g) => g.id !== id);
    for (const [key, groupId] of Object.entries(this.boards.assign)) if (groupId === id) delete this.boards.assign[key];
    await this.save();
  }

  async reorder(ids: string[]): Promise<void> {
    const byId = new Map(this.boards.groups.map((g) => [g.id, g]));
    const ordered = ids.map((id) => byId.get(id)).filter((g): g is BoardGroup => Boolean(g));
    const rest = this.boards.groups.filter((g) => !ids.includes(g.id));
    this.boards.groups = [...ordered, ...rest];
    await this.save();
  }

  async assign(target: MapTarget, groupId: string | null): Promise<void> {
    const key = targetKey(target);
    if (groupId === null) delete this.boards.assign[key];
    else {
      this.find(groupId);
      this.boards.assign[key] = groupId;
    }
    await this.save();
  }

  /** Drops mappings for a removed host. */
  async forgetHost(hostId: string): Promise<void> {
    for (const key of Object.keys(this.boards.assign)) if (key.startsWith(`${hostId}:`)) delete this.boards.assign[key];
    await this.save();
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(this.boards, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, this.file);
  }
}
