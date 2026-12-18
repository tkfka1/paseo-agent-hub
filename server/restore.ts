import { formatError, type AutoApprover } from "./autoapprove.js";
import type { Automation } from "./automation.js";
import {
  importBackupWithPrevious,
  rollbackImportedKeysDetailed,
  validateBackup,
  type BackupImport,
  type BackupRollbackError,
  type RollbackReport,
} from "./backup.js";
import type { BoardStore } from "./boards.js";
import type { FavoritesController } from "./controller.js";
import type { HostManager } from "./hostManager.js";
import type { Notifier } from "./notify.js";
import type { RecordStore } from "./records.js";
import { RestoreGate } from "./restoreGate.js";
import type { HubSettingsStore } from "./settings.js";
import type { Storage } from "./storage.js";
import type { ThumbStore } from "./thumbs.js";
import { reconcileHostMetrics } from "./hostMetrics.js";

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
  await manager.reloadStore();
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

function isRollbackFailure(error: unknown): error is BackupRollbackError {
  return typeof error === "object" && error !== null && (error as { rollbackFailed?: unknown }).rollbackFailed === true;
}

/**
 * One recovery attempt after any restore failure: reload every service (including HostStore) from
 * the storage state that actually exists now, then reconnect hosts. If this single attempt fails,
 * the caller permanently closes the restore gate instead of reopening it with divergent memory.
 */
async function recoverAfterFailure(services: RestoreServices, original: unknown, context: string): Promise<boolean> {
  try {
    await services.manager.stop();
    reconcileHostMetrics([]);
    await reloadServices(services);
    await services.manager.start();
    reconcileHostMetrics(services.manager.hosts());
    return true;
  } catch (error) {
    console.warn("[restore] recovery reload failed; keeping restore gate closed", {
      context,
      error: formatError(error),
      original: formatError(original),
    });
    return false;
  }
}

async function runExclusiveRestore(services: RestoreServices, work: () => Promise<void>): Promise<void> {
  const gate = services.gate ?? new RestoreGate();
  await gate.exclusive(
    async () => {
      let failure: { error: unknown } | null = null;
      let prepared = false;
      try {
        // Stop again after draining: an in-flight shared operation may have reconnected a host
        // while the restore was waiting for it to finish.
        await services.manager.stop();
        reconcileHostMetrics([]);
        prepared = true;
        prepareRestore(services);
        await work();
        await services.manager.start();
        reconcileHostMetrics(services.manager.hosts());
      } catch (error) {
        failure = { error };
      }
      if (failure) {
        if (prepared) {
          const recovered = await recoverAfterFailure(services, failure.error, "restore failure");
          if (!recovered) gate.failClosed();
        } else {
          // Hosts may already have been stopped before validation/prepare; reconnect from storage.
          try {
            await services.manager.start();
            reconcileHostMetrics(services.manager.hosts());
          } catch (reconnectError) {
            console.warn("[restore] host reconnect failed after restore error", {
              error: formatError(reconnectError),
              original: formatError(failure.error),
            });
            reconcileHostMetrics([]);
            gate.failClosed();
          }
        }
        throw failure.error;
      }
    },
    async () => {
      await services.manager.stop();
      reconcileHostMetrics([]);
    },
  );
}

/** Stops hosts, imports a validated backup, reloads every stateful service, then reconnects hosts. */
export async function restoreBackup(services: RestoreServices, input: unknown): Promise<string[]> {
  // Reject malformed input before any mutation (including stopping hosts or invalidating services).
  validateBackup(input);
  let written: string[] = [];
  try {
    await runExclusiveRestore(services, async () => {
      let imported: BackupImport;
      try {
        imported = await importBackupWithPrevious(services.storage, input);
      } catch (importError) {
        if (isRollbackFailure(importError)) {
          console.warn("[restore] backup import rollback failed; reloading services from current storage", {
            rollbackErrors: importError.rollbackErrors,
            possiblyModifiedKeys: importError.possiblyModifiedKeys,
            cause: formatError(importError.cause),
          });
        }
        throw importError;
      }
      written = imported.written;
      try {
        await reloadServices(services);
      } catch (reloadError) {
        // The import changed storage but services could not all load it. Put the pre-import values
        // back; the caller then reloads every service from whatever storage actually remains.
        let rollback: RollbackReport = { errors: [], failedKeys: [] };
        try {
          rollback = await rollbackImportedKeysDetailed(services.storage, imported.previous);
        } catch (rollbackError) {
          rollback = { errors: [`rollback threw: ${formatError(rollbackError)}`], failedKeys: [...imported.previous.keys()] };
        }
        if (rollback.errors.length) {
          console.warn("[restore] could not restore every pre-import key", {
            errors: rollback.errors,
            possiblyModifiedKeys: rollback.failedKeys,
            original: formatError(reloadError),
          });
          if (reloadError && typeof reloadError === "object") {
            try {
              Object.assign(reloadError, {
                rollbackFailed: true,
                rollbackErrors: [...rollback.errors],
                possiblyModifiedKeys: [...rollback.failedKeys],
              });
            } catch {
              // Non-extensible error object; outer audit still receives the imported keys.
            }
          }
        }
        throw reloadError;
      }
    });
  } catch (error) {
    // Expose keys that remain modified after a failed rollback (or were imported before a later
    // reload failure) as structured metadata so HTTP audit records them outside the clipped message.
    if (error && typeof error === "object") {
      try {
        const rollbackFailure = isRollbackFailure(error);
        const possibleRaw = rollbackFailure ? (error as { possiblyModifiedKeys?: unknown }).possiblyModifiedKeys : undefined;
        const possibleKeys = Array.isArray(possibleRaw) ? possibleRaw.filter((key): key is string => typeof key === "string") : [];
        const keys = rollbackFailure && possibleKeys.length ? possibleKeys : written;
        if (keys.length) (error as { restoredKeys?: string[] }).restoredKeys = [...keys];
      } catch {
        // Non-extensible error object; the route still reads rollback fields when present.
      }
    }
    throw error;
  }
  return written;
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
  await runExclusiveRestore(services, () => reloadServices(services));
}
