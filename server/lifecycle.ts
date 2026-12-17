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

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
/** Upper bound for the watchdog (24 hours); also stays well below Node's setTimeout clamping range. */
export const MAX_SHUTDOWN_TIMEOUT_MS = 86_400_000;

export function validateShutdownTimeoutMs(value: unknown, label = "timeoutMs"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 1 || value > MAX_SHUTDOWN_TIMEOUT_MS) {
    throw new RangeError(`${label} must be a finite integer between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS} ms`);
  }
  return value;
}

/** Parses HUB_SHUTDOWN_TIMEOUT_MS strictly so empty/NaN/Infinity/negative/fractional values fail fast. */
export function parseShutdownTimeoutMs(raw: string | undefined, envName = "HUB_SHUTDOWN_TIMEOUT_MS"): number {
  if (raw === undefined) return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new RangeError(`${envName} must be a positive integer between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS} ms`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SHUTDOWN_TIMEOUT_MS) {
    throw new RangeError(`${envName} must be a positive integer between 1 and ${MAX_SHUTDOWN_TIMEOUT_MS} ms`);
  }
  return value;
}

function describeError(error: unknown): string {
  try {
    if (error instanceof Error) return error.message || error.name;
    return String(error);
  } catch {
    return "unprintable error";
  }
}

function normalizeExitCode(code: number | undefined): number {
  return typeof code === "number" && Number.isFinite(code) && code !== 0 ? 1 : 0;
}

/** Builds the signal entry point used by server/index.ts: the first signal starts shutdown, repeats are logged and ignored. */
export function createShutdownSignalHandler(
  shutdown: (reason: string, exitCode?: number) => Promise<void>,
  options: {
    log?: (message: string, extra?: Record<string, unknown>) => void;
    timeoutMs: number;
  },
): (signal: string) => void {
  let received = false;
  const safeLog = (message: string, extra?: Record<string, unknown>) => {
    try {
      options.log?.(message, extra);
    } catch (error) {
      try {
        console.error(`[shutdown] ${message}`, extra, `(log handler failed: ${describeError(error)})`);
      } catch {
        // Last-resort reporting failed; shutdown must continue.
      }
    }
  };
  return (signal: string): void => {
    if (received) {
      safeLog("repeated shutdown signal ignored; graceful shutdown already in progress", { signal, timeoutMs: options.timeoutMs });
      return;
    }
    received = true;
    void shutdown(signal, 0);
  };
}

/**
 * Returns `shutdown(reason, exitCode)`; the first call starts the sequence and later calls share its promise.
 * A later call may only escalate the exit code to a higher severity (0 → 1), never downgrade it. Each step
 * is isolated so a failure is logged and later steps still run. The watchdog timer stays referenced until
 * shutdown finishes; on timeout it calls exit(1) once and the returned promise settles. Logging and exit
 * callbacks are invoked defensively so a throwing logger/exit handler cannot prevent settlement.
 */
export function createShutdown({ steps, timeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS, exit, log }: ShutdownOptions): (reason: string, exitCode?: number) => Promise<void> {
  const timeout = validateShutdownTimeoutMs(timeoutMs, "timeoutMs");
  let started: Promise<void> | null = null;
  let resolved = false;
  let finished = false;
  let finishedCode = -1;
  let requestedCode = 0;
  let timer: NodeJS.Timeout | null = null;
  let resolveDone!: () => void;

  const safeLog = (message: string, extra?: Record<string, unknown>): void => {
    try {
      log?.(message, extra);
    } catch (error) {
      try {
        console.error(`[shutdown] ${message}`, extra, `(log handler failed: ${describeError(error)})`);
      } catch {
        // Last-resort reporting failed; shutdown must still settle.
      }
    }
  };

  const invokeExit = (code: number): void => {
    try {
      exit(code);
    } catch (error) {
      safeLog("shutdown exit handler failed", { exitCode: code, error: describeError(error) });
      try {
        console.error(`[shutdown] exit(${code}) failed: ${describeError(error)}`);
      } catch {
        // Nothing else can safely be done.
      }
    }
  };

  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    finishedCode = code;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      invokeExit(code);
    } finally {
      if (!resolved) {
        resolved = true;
        resolveDone();
      }
    }
  };

  return (reason: string, exitCode = 0): Promise<void> => {
    const code = normalizeExitCode(exitCode);
    if (started) {
      if (code > requestedCode) {
        const previous = requestedCode;
        requestedCode = code;
        safeLog("shutdown exit code escalated", { reason, from: previous, to: code, duringShutdown: !finished });
        if (finished && finishedCode < code) {
          finishedCode = code;
          try {
            invokeExit(code);
          } catch (error) {
            safeLog("shutdown exit handler failed", { exitCode: code, error: describeError(error) });
          }
        }
      }
      return started;
    }

    requestedCode = code;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    started = done;
    timer = setTimeout(() => {
      timer = null;
      safeLog("graceful shutdown timed out", { reason, timeoutMs: timeout });
      finish(1);
    }, timeout);
    // Deliberately referenced until shutdown finishes so a handle-less hanging step cannot let the process exit 0.
    // Start steps on a microtask so `started` is assigned before the first step runs even if it re-enters synchronously.
    void Promise.resolve()
      .then(async () => {
        let failed = false;
        for (const step of steps) {
          if (finished) break;
          try {
            await step.run();
          } catch (error) {
            failed = true;
            safeLog("shutdown step failed", { reason, step: step.name, error: describeError(error) });
          }
        }
        if (!finished) finish(failed ? 1 : requestedCode);
      })
      .catch((error) => {
        safeLog("shutdown sequence failed", { reason, error: describeError(error) });
        requestedCode = 1;
        finish(1);
      });
    return started;
  };
}
