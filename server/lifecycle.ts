/** Ordered, idempotent graceful shutdown with a watchdog and error isolation. */
export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

export interface ShutdownOptions {
  steps: ShutdownStep[];
  timeoutMs?: number;
  exit: (code: number) => void;
  log?: (message: string, extra?: Record<string, unknown>) => void;
}

/**
 * Returns `shutdown(reason, exitCode)`; the first call wins, later signals share its promise.
 * A step that fails is logged and the remaining steps still run. If the whole sequence exceeds
 * `timeoutMs`, exit(1) is called once and the process is expected to terminate (watchdog).
 */
export function createShutdown({ steps, timeoutMs = 10_000, exit, log }: ShutdownOptions): (reason: string, exitCode?: number) => Promise<void> {
  let started: Promise<void> | null = null;
  return (reason: string, exitCode = 0): Promise<void> => {
    if (started) return started;
    started = (async () => {
      let finished = false;
      const finish = (code: number) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        exit(code);
      };
      const timer = setTimeout(() => {
        log?.("graceful shutdown timed out", { reason, timeoutMs });
        finish(1);
      }, timeoutMs);
      timer.unref?.();
      let failed = false;
      for (const step of steps) {
        if (finished) break;
        try {
          await step.run();
        } catch (error) {
          failed = true;
          log?.("shutdown step failed", { reason, step: step.name, error: error instanceof Error ? error.message : String(error) });
        }
      }
      finish(failed || exitCode !== 0 ? 1 : 0);
    })();
    return started;
  };
}
