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
 * Shared `run` calls nested inside another active shared operation (same async context) bypass the
 * restore block instead of waiting behind the restore that is draining the outer operation. Each
 * nested call is still counted separately, so a fire-and-forget nested operation cannot silently
 * outlive the outer operation's drain window.
 */
export class RestoreGate {
  private active = 0;
  private blocking = false;
  private closed = false;
  private exclusiveBusy = false;
  private readonly sharedScope = new AsyncLocalStorage<SharedScope>();
  private readonly drainWaiters: Array<() => void> = [];
  private readonly openWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private readonly exclusiveWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  private closedError(): Error {
    return Object.assign(new Error("Restore gate is closed after an incomplete restore; restart the hub before restoring again."), {
      statusCode: 503,
      code: "restore_gate_closed",
    });
  }

  private endShared(): void {
    this.active -= 1;
    if (this.active === 0 && this.drainWaiters.length) {
      for (const wake of this.drainWaiters.splice(0)) wake();
    }
  }

  private async runTracked<T>(fn: () => Promise<T> | T): Promise<T> {
    this.active += 1;
    const token: SharedScope = { active: true };
    try {
      return await this.sharedScope.run(token, fn);
    } finally {
      token.active = false;
      this.endShared();
    }
  }

  private async waitForOpen(): Promise<void> {
    if (this.closed) throw this.closedError();
    if (!this.blocking) return;
    await new Promise<void>((resolve, reject) => this.openWaiters.push({ resolve, reject }));
    if (this.closed) throw this.closedError();
  }

  /** Runs one normal operation, waiting if a restore is in progress. */
  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    const current = this.sharedScope.getStore();
    if (current?.active) {
      if (this.closed) throw this.closedError();
      // Part of an active shared operation that restore must drain; still count this scope so an
      // unawaited nested operation keeps the drain open until it finishes too.
      return await this.runTracked(fn);
    }
    if (this.closed) throw this.closedError();
    if (this.blocking) await this.waitForOpen();
    return await this.runTracked(fn);
  }

  /**
   * Starts a normal operation only when no restore is blocking. Returns null during a restore so
   * event-driven persistence can drop stale pre-restore snapshots instead of overwriting restored data.
   * A write emitted by an already-active operation is still allowed and counted, so the operation
   * finishes consistently before the restore imports.
   */
  runIfOpen<T>(fn: () => Promise<T> | T): Promise<T> | null {
    if (this.closed) return null;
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
    await this.waitForOpen();
  }

  /**
   * Permanently blocks shared work after a restore left memory and storage in an unreconciled
   * state. The gate stays closed so no later write can overwrite data based on divergent memory.
   */
  failClosed(): void {
    this.closed = true;
    this.blocking = true;
    const error = this.closedError();
    // Reject every waiter instead of leaving requests and internal work hanging forever.
    for (const waiter of this.openWaiters.splice(0)) waiter.reject(error);
    for (const waiter of this.exclusiveWaiters.splice(0)) waiter.reject(error);
  }

  /**
   * Blocks new shared work, runs `beforeDrain` (for example stopping host connections), drains
   * active shared work, then runs `fn` exclusively. `beforeDrain` must not invalidate state that
   * active shared work still needs; do that inside `fn` after the drain completes.
   */
  async exclusive<T>(fn: () => Promise<T> | T, beforeDrain?: () => Promise<unknown> | unknown): Promise<T> {
    if (this.closed) throw this.closedError();
    while (this.exclusiveBusy) {
      if (this.closed) throw this.closedError();
      await new Promise<void>((resolve, reject) => this.exclusiveWaiters.push({ resolve, reject }));
      if (this.closed) throw this.closedError();
    }
    if (this.closed) throw this.closedError();
    this.exclusiveBusy = true;
    this.blocking = true;
    try {
      if (beforeDrain) await beforeDrain();
      if (this.active > 0) {
        await new Promise<void>((resolve) => this.drainWaiters.push(resolve));
      }
      return await fn();
    } finally {
      this.exclusiveBusy = false;
      if (!this.closed) {
        this.blocking = false;
        for (const waiter of this.openWaiters.splice(0)) waiter.resolve();
        const next = this.exclusiveWaiters.shift();
        next?.resolve();
      } else {
        // failClosed() normally rejected these already; keep the invariant if it raced with teardown.
        const error = this.closedError();
        for (const waiter of this.openWaiters.splice(0)) waiter.reject(error);
        for (const waiter of this.exclusiveWaiters.splice(0)) waiter.reject(error);
      }
    }
  }
}
