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

const RECONCILE_ATTEMPTS = 3;

function isRollbackFailure(error: unknown): error is BackupRollbackError {
  return typeof error === "object" && error !== null && (error as { rollbackFailed?: unknown }).rollbackFailed === true;
}

/**
 * Reloads every service from the storage state that actually exists now. Restoring the gate/reusing
 * hosts is only safe once all service memory agrees with storage, so retry transient failures and
 * report false if reconciliation still cannot complete (the caller then fails closed).
 */
async function reconcileServices(services: RestoreServices, original: unknown, context: string): Promise<boolean> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RECONCILE_ATTEMPTS; attempt++) {
    try {
      await reloadServices(services);
      return true;
    } catch (error) {
      lastError = error;
      console.warn("[restore] service reconciliation failed", {
        context,
        attempt,
        attempts: RECONCILE_ATTEMPTS,
        error: formatError(error),
        original: formatError(original),
      });
    }
  }
  console.warn("[restore] services could not be reconciled with storage; keeping restore gate closed", {
    context,
    error: formatError(lastError),
    original: formatError(original),
  });
  return false;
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
      let prepared = false;
      let reconciled = true;
      try {
        // Stop again after draining: an in-flight shared operation may have reconnected a host
        // while the restore was waiting for it to finish.
        await services.manager.stop();
        // Invalidate/quiesce services only after the drain, so committed in-flight work completes
        // normally and cannot be invalidated mid-write.
        prepared = true;
        prepareRestore(services);
        await fn();
      } catch (error) {
        failure = { error };
        if (prepared) reconciled = await reconcileServices(services, error, "reload failure");
      }
      if (reconciled) await reconnectHosts(services, failure);
      else gate.failClosed();
      if (failure) throw failure.error;
    },
    async () => {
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
      let prepared = false;
      let reconciled = true;
      try {
        // Stop again after draining: an in-flight shared operation may have reconnected a host
        // while the restore was waiting for it to finish.
        await services.manager.stop();
        // Reject malformed input before invalidating services or touching storage.
        validateBackup(input);
        // Invalidate/quiesce services only after the drain, so committed in-flight work completes
        // normally and cannot be invalidated mid-write.
        prepared = true;
        prepareRestore(services);
        let imported: BackupImport | null = null;
        try {
          imported = await importBackupWithPrevious(services.storage, input);
        } catch (importError) {
          failure = { error: importError };
          if (isRollbackFailure(importError)) {
            console.warn("[restore] backup import rollback failed; reconciling services from current storage", {
              rollbackErrors: importError.rollbackErrors,
              possiblyModifiedKeys: importError.possiblyModifiedKeys,
              cause: formatError(importError.cause),
            });
          }
          // Storage may have rolled back cleanly or been left partially restored; either way,
          // reload every service from the storage that actually remains before reopening writes.
          reconciled = await reconcileServices(services, importError, "import failure");
        }
        if (!failure && imported) {
          written = imported.written;
          try {
            await reloadServices(services);
          } catch (reloadError) {
            failure = { error: reloadError };
            // The import changed storage but services could not all load it. Put the pre-import
            // values back and reload every service so memory and storage agree again before the
            // gate reopens.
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
            }
            reconciled = await reconcileServices(services, reloadError, "reload failure");
          }
        }
      } catch (error) {
        failure = { error };
        if (prepared) reconciled = await reconcileServices(services, error, "restore failure");
      }
      // Only reuse the restore gate/reconnect hosts once services are known to match storage.
      if (reconciled) await reconnectHosts(services, failure);
      else gate.failClosed();
      if (failure) throw failure.error;
      return written;
    },
    async () => {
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
