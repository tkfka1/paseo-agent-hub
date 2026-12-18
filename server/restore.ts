import type { AutoApprover } from "./autoapprove.js";
import type { Automation } from "./automation.js";
import { importBackup } from "./backup.js";
import type { BoardStore } from "./boards.js";
import type { FavoritesController } from "./controller.js";
import type { HostManager } from "./hostManager.js";
import type { Notifier } from "./notify.js";
import type { RecordStore } from "./records.js";
import { RestoreGate } from "./restoreGate.js";
import type { HubSettingsStore } from "./settings.js";
import type { Storage } from "./storage.js";
import type { ThumbStore } from "./thumbs.js";

export { RestoreGate } from "./restoreGate.js";

export interface RestoreServices {
  storage: Storage;
  manager: HostManager;
  boards: BoardStore;
  records: RecordStore;
  thumbs: ThumbStore;
  settings: HubSettingsStore;
  notifier: Notifier;
  autoApprover: AutoApprover;
  automation: Automation;
  controller: FavoritesController;
  publishBoards: () => void;
  /** Shared gate used by services and mutating routes; created per hub in index.ts. */
  gate?: RestoreGate;
}

/**
 * Persists held messages/turns written by host connections. Writes started before a restore are
 * drained by the restore gate; events emitted while a restore owns storage are dropped because the
 * restored keys were already loaded and stale pre-restore snapshots must not overwrite them.
 */
export function bindHostStatePersistence(manager: Pick<HostManager, "on">, storage: Storage, gate: RestoreGate): void {
  const persist = (key: "held" | "turns") => (items: unknown) => {
    const write = gate.runIfOpen(() => storage.set(key, items));
    if (write) void write.catch(() => {});
  };
  manager.on("held", persist("held"));
  manager.on("turns", persist("turns"));
}

async function reloadServices(services: RestoreServices): Promise<void> {
  const { storage, manager, boards, records, thumbs, settings, notifier, autoApprover, automation, controller, publishBoards } = services;
  await boards.load();
  await records.reload();
  await thumbs.load();
  const held = manager.held.load(await storage.get("held"));
  const turns = manager.turns.load(await storage.get("turns"));
  await settings.reload();
  await notifier.reload();
  await autoApprover.reload();
  await automation.reload();
  await controller.reload();
  publishBoards();
  manager.emit("held", held);
  manager.emit("turns", turns);
}

function prepareRestore(services: RestoreServices): void {
  services.notifier.beginRestore();
  services.autoApprover.beginRestore();
  services.automation.beginRestore();
  services.controller.beginRestore();
}

async function reloadExclusive(services: RestoreServices, fn: () => Promise<void>): Promise<void> {
  const gate = services.gate ?? new RestoreGate();
  await gate.exclusive(
    async () => {
      try {
        await fn();
      } finally {
        // Reconnect even if one service reload failed, so a failed restore does not leave the hub offline.
        await services.manager.start();
      }
    },
    async () => {
      prepareRestore(services);
      await services.manager.stop();
    },
  );
}

/** Stops hosts, imports a validated backup, reloads every stateful service, then reconnects hosts. */
export async function restoreBackup(services: RestoreServices, input: unknown): Promise<string[]> {
  const gate = services.gate ?? new RestoreGate();
  return gate.exclusive(
    async () => {
      try {
        const written = await importBackup(services.storage, input);
        await reloadServices(services);
        return written;
      } finally {
        // Reconnect even if the import or a reload failed, so the hub does not stay offline.
        await services.manager.start();
      }
    },
    async () => {
      prepareRestore(services);
      await services.manager.stop();
    },
  );
}

/**
 * Reloads every stateful service backed up from storage after an import.
 *
 * Host connections are stopped first so events from stale connections cannot hit pre-restore
 * services (or write stale held/turn state back to storage). Restored services are loaded before
 * hosts reconnect, so the new connections see restored held messages/turns and the reloaded
 * auto-approve rules, notification filters, controller and automation state immediately.
 */
export async function reloadAfterRestore(services: RestoreServices): Promise<void> {
  await reloadExclusive(services, () => reloadServices(services));
}
