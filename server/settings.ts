import type { Storage } from "./storage.js";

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

  constructor(
    private readonly storage: Storage,
    /** Called after load/reload/update so listeners (such as the notifier filter) stay in sync. */
    private readonly onChange?: (settings: HubSettings) => void,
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

  async update(patch: { notify?: Partial<Record<HubAlertKind, boolean>> }): Promise<HubSettings> {
    const next = HubSettingsStore.normalize({
      notify: { ...this.settings.notify, ...(patch.notify ?? {}) },
    });
    await this.storage.set("settings", next);
    this.settings = next;
    const value = this.get();
    this.onChange?.(value);
    return value;
  }
}
