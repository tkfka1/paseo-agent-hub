import { randomUUID } from "node:crypto";
import { parseHostTarget } from "@getpaseo/client/node";
import type { Storage } from "./storage.js";

export interface SavedHost {
  id: string;
  label: string;
  /** Connection string, possibly with a password. Never sent to browsers. */
  connection: string;
  enabled: boolean;
  createdAt: string;
}

/** Validates a connection string and returns a credential-free description. */
export function describeConnection(connection: string): string {
  return parseHostTarget(connection).description;
}

export class HostStore {
  private hosts: SavedHost[] = [];
  constructor(private readonly storage: Storage) {}

  async load(): Promise<SavedHost[]> {
    this.hosts = (await this.storage.get<SavedHost[]>("hosts")) ?? [];
    return this.list();
  }

  list(): SavedHost[] {
    return this.hosts.map((host) => ({ ...host }));
  }

  get(id: string): SavedHost | undefined {
    return this.hosts.find((host) => host.id === id);
  }

  async add(input: { label: string; connection: string }): Promise<SavedHost> {
    describeConnection(input.connection);
    const host: SavedHost = {
      id: `h_${randomUUID().slice(0, 8)}`,
      label: input.label.trim() || describeConnection(input.connection),
      connection: input.connection.trim(),
      enabled: true,
      createdAt: new Date().toISOString(),
    };
    this.hosts.push(host);
    await this.save();
    return host;
  }

  async update(id: string, patch: Partial<Pick<SavedHost, "label" | "connection" | "enabled">>): Promise<SavedHost> {
    const host = this.get(id);
    if (!host) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
    if (patch.connection !== undefined) {
      describeConnection(patch.connection);
      host.connection = patch.connection.trim();
    }
    if (patch.label !== undefined) host.label = patch.label.trim() || host.label;
    if (patch.enabled !== undefined) host.enabled = patch.enabled;
    await this.save();
    return host;
  }

  async remove(id: string): Promise<void> {
    this.hosts = this.hosts.filter((host) => host.id !== id);
    await this.save();
  }

  private async save(): Promise<void> {
    await this.storage.set("hosts", this.hosts);
  }
}
