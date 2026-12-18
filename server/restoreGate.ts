import { AsyncLocalStorage } from "node:async_hooks";

interface SharedScope {
  active: boolean;
}

/**
 * Coordinates an exclusive restore with normal mutating work.
 *
 * Shared work runs normally and is counted so a restore can drain it. Starting an exclusive
 * section blocks new shared work synchronously, waits for all active shared work to finish, then
 * runs the restore alone. Work that arrives meanwhile waits and runs against the restored state.
 *
 * Shared `run` calls nested inside another active shared operation (same async context) join that
 * operation instead of waiting behind a restore that is itself waiting for the outer operation.
 * This makes a multi-step operation one drainable unit without deadlocking against a restore.
 */
export class RestoreGate {
  private active = 0;
  private blocking = false;
  private exclusiveBusy = false;
  private readonly sharedScope = new AsyncLocalStorage<SharedScope>();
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
    const current = this.sharedScope.getStore();
    if (current?.active) {
      // Already part of an active shared operation that restore must drain before starting.
      return await fn();
    }
    while (this.blocking) {
      await new Promise<void>((resolve) => this.openWaiters.push(resolve));
    }
    this.active += 1;
    const token: SharedScope = { active: true };
    try {
      return await this.sharedScope.run(token, fn);
    } finally {
      token.active = false;
      this.endShared();
    }
  }

  /**
   * Starts a normal operation only when no restore is blocking. Returns null during a restore so
   * event-driven persistence can drop stale pre-restore snapshots instead of overwriting restored data.
   * A write emitted by an already-active operation is still allowed and counted, so the operation
   * finishes consistently before the restore imports.
   */
  runIfOpen<T>(fn: () => Promise<T> | T): Promise<T> | null {
    const current = this.sharedScope.getStore();
    if (this.blocking && !current?.active) return null;
    this.active += 1;
    const token: SharedScope = { active: true };
    let promise: Promise<T>;
    try {
      promise = Promise.resolve(this.sharedScope.run(token, fn));
    } catch (error) {
      token.active = false;
      this.endShared();
      throw error;
    }
    return promise.finally(() => {
      token.active = false;
      this.endShared();
    });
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
