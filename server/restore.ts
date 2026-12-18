import { formatError, type AutoApprover } from "./autoapprove.js";
import type { Automation } from "./automation.js";
import { importBackupWithPrevious, rollbackImportedKeys } from "./backup.js";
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

async function reconnectHosts(services: RestoreServices, pendingError: { error: unknown } | null): Promise<void> {
  try {
    await services.manager.start();
  } catch (startError) {
    if (!pendingError) throw startError;
    // Preserve the original restore error; report the reconnect failure without replacing it.
    console.warn("[restore] host reconnect failed after restore error", {
      error: formatError(startError),
      original: formatError(pendingError.error),
    });
  }
}

async function reloadExclusive(services: RestoreServices, fn: () => Promise<void>): Promise<void> {
  const gate = services.gate ?? new RestoreGate();
  await gate.exclusive(
    async () => {
      let failure: { error: unknown } | null = null;
      try {
        // Stop again after draining: an in-flight shared operation may have reconnected a host
        // while the restore was waiting for it to finish.
        await services.manager.stop();
        await fn();
      } catch (error) {
        failure = { error };
      }
      await reconnectHosts(services, failure);
      if (failure) throw failure.error;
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
      let written: string[] = [];
      let failure: { error: unknown } | null = null;
      let consistent = true;
      try {
        // Stop again after draining: an in-flight shared operation may have reconnected a host
        // while the restore was waiting for it to finish.
        await services.manager.stop();
        const imported = await importBackupWithPrevious(services.storage, input);
        written = imported.written;
        try {
          await reloadServices(services);
        } catch (reloadError) {
          failure = { error: reloadError };
          // The import changed storage but services could not all load it. Put the pre-import
          // values back and reload every service so memory and storage agree again before the
          // gate reopens.
          const rollbackErrors = await rollbackImportedKeys(services.storage, imported.previous);
          if (rollbackErrors.length) {
            console.warn("[restore] could not restore every pre-import key", {
              errors: rollbackErrors,
              original: formatError(reloadError),
            });
          }
          try {
            await reloadServices(services);
          } catch (rollbackReloadError) {
            consistent = false;
            console.warn("[restore] failed to reload services after rollback", {
              error: formatError(rollbackReloadError),
              original: formatError(reloadError),
            });
          }
        }
      } catch (error) {
        failure = { error };
      }
      // Only reconnect hosts once services are known to match storage.
      if (consistent) await reconnectHosts(services, failure);
      if (failure) throw failure.error;
      return written;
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
