import type { AutoApprover } from "./autoapprove.js";
import type { Automation } from "./automation.js";
import type { BoardStore } from "./boards.js";
import type { FavoritesController } from "./controller.js";
import type { HostManager } from "./hostManager.js";
import type { Notifier } from "./notify.js";
import type { RecordStore } from "./records.js";
import type { HubSettingsStore } from "./settings.js";
import type { Storage } from "./storage.js";
import type { ThumbStore } from "./thumbs.js";
import { reconcileHostMetrics } from "./hostMetrics.js";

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
  const { storage, manager, boards, records, thumbs, settings, notifier, autoApprover, automation, controller, publishBoards } = services;
  await manager.stop();
  reconcileHostMetrics([]);
  try {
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
  } finally {
    // Reconnect even if one service reload failed, so a failed restore does not leave the hub offline.
    await manager.start();
    reconcileHostMetrics(manager.hosts());
  }
}
