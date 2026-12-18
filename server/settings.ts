import { RestoreGate } from "./restoreGate.js";
import { isCommittedWriteError, type Storage } from "./storage.js";

export type HubAlertKind = "permission" | "finished" | "error" | "updates";

export interface HubSettings {
  notify: Record<HubAlertKind, boolean>;
}

const DEFAULT_SETTINGS: HubSettings = {
  notify: { permission: true, finished: true, error: true, updates: true },
};

/** Hub-wide settings kept under the `settings` storage key. */
export class HubSettingsStore {
  private settings: HubSettings = structuredClone(DEFAULT_SETTINGS);
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: Storage,
    /** Called after load/reload/update so listeners (such as the notifier filter) stay in sync. */
    private readonly onChange?: (settings: HubSettings) => void,
    private readonly gate: RestoreGate = new RestoreGate(),
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

  private static normalize(saved: Partial<HubSettings> | undefined): HubSettings {
    const notify: Partial<Record<HubAlertKind, boolean>> = saved?.notify ?? {};
    return {
      notify: {
        permission: typeof notify.permission === "boolean" ? notify.permission : DEFAULT_SETTINGS.notify.permission,
        finished: typeof notify.finished === "boolean" ? notify.finished : DEFAULT_SETTINGS.notify.finished,
        error: typeof notify.error === "boolean" ? notify.error : DEFAULT_SETTINGS.notify.error,
        updates: typeof notify.updates === "boolean" ? notify.updates : DEFAULT_SETTINGS.notify.updates,
      },
    };
  }

  async load(): Promise<HubSettings> {
    await this.queue;
    this.settings = HubSettingsStore.normalize(await this.storage.get<Partial<HubSettings>>("settings"));
    const value = this.get();
    this.onChange?.(value);
    return value;
  }

  async reload(): Promise<HubSettings> {
    return this.load();
  }

  get(): HubSettings {
    return structuredClone(this.settings);
  }

  update(patch: { notify?: Partial<Record<HubAlertKind, boolean>> }): Promise<HubSettings> {
    const run = this.gate.run(() => {
      const operation = this.queue.then(async () => {
        const next = HubSettingsStore.normalize({
          notify: { ...this.settings.notify, ...(patch.notify ?? {}) },
        });
        try {
          await this.storage.set("settings", next);
        } catch (error) {
          if (!isCommittedWriteError(error)) throw error;
          this.warn?.("settings write was committed but directory sync failed", { error: (error as Error).message });
        }
        this.settings = next;
        const value = this.get();
        this.onChange?.(value);
        return value;
      });
      this.queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
    return run;
  }
}
