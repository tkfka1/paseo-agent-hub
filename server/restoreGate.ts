/**
 * Coordinates an exclusive restore with normal mutating work.
 *
 * Shared work runs normally and is counted so a restore can drain it. Starting an exclusive
 * section blocks new shared work synchronously, waits for all active shared work to finish, then
 * runs the restore alone. Work that arrives meanwhile waits and runs against the restored state.
 */
export class RestoreGate {
  private active = 0;
  private blocking = false;
  private exclusiveBusy = false;
  private readonly drainWaiters: Array<() => void> = [];
  private readonly openWaiters: Array<() => void> = [];
  private readonly exclusiveWaiters: Array<() => void> = [];

  private endShared(): void {
    this.active -= 1;
    if (this.active === 0 && this.drainWaiters.length) {
      for (const wake of this.drainWaiters.splice(0)) wake();
    }
  }

  /** Runs one normal operation, waiting if a restore is in progress. */
  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    while (this.blocking) {
      await new Promise<void>((resolve) => this.openWaiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.endShared();
    }
  }

  /**
   * Starts a normal operation only when no restore is blocking. Returns null during a restore so
   * event-driven persistence can drop stale pre-restore snapshots instead of overwriting restored data.
   */
  runIfOpen<T>(fn: () => Promise<T> | T): Promise<T> | null {
    if (this.blocking) return null;
    this.active += 1;
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(fn());
    } catch (error) {
      this.endShared();
      throw error;
    }
    return promise.finally(() => this.endShared());
  }

  /** Waits until no restore is blocking (used by HTTP routes before they start mutating). */
  async waitUntilOpen(): Promise<void> {
    while (this.blocking) {
      await new Promise<void>((resolve) => this.openWaiters.push(resolve));
    }
  }

  /**
   * Blocks new shared work, runs `beforeDrain` (for example stopping host connections), drains
   * active shared work, then runs `fn` exclusively.
   */
  async exclusive<T>(fn: () => Promise<T> | T, beforeDrain?: () => Promise<unknown> | unknown): Promise<T> {
    while (this.exclusiveBusy) {
      await new Promise<void>((resolve) => this.exclusiveWaiters.push(resolve));
    }
    this.exclusiveBusy = true;
    this.blocking = true;
    try {
      if (beforeDrain) await beforeDrain();
      if (this.active > 0) {
        await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
      }
      return await fn();
    } finally {
      this.blocking = false;
      for (const wake of this.openWaiters.splice(0)) wake();
      this.exclusiveBusy = false;
      const next = this.exclusiveWaiters.shift();
      next?.();
    }
  }
}
