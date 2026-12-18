import { randomUUID } from "node:crypto";
import { parseHostTarget } from "@getpaseo/client/node";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";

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
  private queue: Promise<void> = Promise.resolve();
  constructor(
    private readonly storage: Storage,
    readonly gate: RestoreGate = new RestoreGate(),
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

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

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.run(() => {
      const operation = this.queue.then(async () => {
        const before = structuredClone(this.hosts);
        try {
          return await fn();
        } catch (error) {
          // Non-committed storage failures reject after save(); roll memory back so later writes do
          // not persist the failed change. Committed errors resolve save() and keep the new state.
          this.hosts = before;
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

  add(input: { label: string; connection: string }): Promise<SavedHost> {
    return this.mutate(async () => {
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
    });
  }

  update(id: string, patch: Partial<Pick<SavedHost, "label" | "connection" | "enabled">>): Promise<SavedHost> {
    return this.mutate(async () => {
      const index = this.hosts.findIndex((host) => host.id === id);
      if (index < 0) throw Object.assign(new Error("Unknown host"), { statusCode: 404 });
      const current = this.hosts[index];
      const host: SavedHost = { ...current };
      if (patch.connection !== undefined) {
        describeConnection(patch.connection);
        host.connection = patch.connection.trim();
      }
      if (patch.label !== undefined) host.label = patch.label.trim() || host.label;
      if (patch.enabled !== undefined) host.enabled = patch.enabled;
      // Replace the saved object instead of mutating it: a failed write can roll this list back
      // without leaking rejected fields into a live connection's `saved` reference.
      this.hosts = this.hosts.map((item, at) => (at === index ? host : item));
      await this.save();
      return host;
    });
  }

  remove(id: string): Promise<void> {
    return this.mutate(async () => {
      this.hosts = this.hosts.filter((host) => host.id !== id);
      await this.save();
    });
  }

  private async save(): Promise<void> {
    await commitStorageWrite("hosts write", () => this.storage.set("hosts", this.hosts), this.warn);
  }
}
