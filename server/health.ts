import type { FastifyInstance } from "fastify";
import type { Storage } from "./storage.js";

export type ReadinessErrorCode = "storage_timeout" | "storage_unavailable";

export type ReadinessResult =
  | { ok: true; storage: string }
  | { ok: false; storage: string; error: ReadinessErrorCode };

export interface ReadinessOptions {
  /** Bound for the storage read, so a dead database/pool cannot hang the probe forever. */
  timeoutMs?: number;
  /** Server-side diagnostics only; never part of the HTTP response. */
  onFailure?: (failure: { code: ReadinessErrorCode; error: unknown }) => void;
}

/** Default probe timeout, kept below the 3s Docker health-check timeout. */
export const READINESS_TIMEOUT_MS = 2000;

/** Human-readable server-side detail for storage errors; the public response stays generic. */
export function describeReadinessFailure(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * Readiness: the hub can serve and its storage answers a small read, bounded by a timeout.
 * Failure details are returned only to `onFailure` (for server logs), never in the result.
 */
export async function readiness(storage: Storage, options: ReadinessOptions = {}): Promise<ReadinessResult> {
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const read = Promise.resolve().then(() => storage.get("settings"));
  try {
    await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`storage readiness timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    return { ok: true, storage: storage.kind };
  } catch (error) {
    const code: ReadinessErrorCode = timedOut ? "storage_timeout" : "storage_unavailable";
    options.onFailure?.({ code, error });
    return { ok: false, storage: storage.kind, error: code };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Shares one underlying storage read among probes, and keeps that read as the single-flight gate
 * until it settles. A timed-out read stays pending across later polls: they return storage_timeout
 * immediately without starting another query (and without repeating the timeout log).
 */
export function createReadinessProbe(storage: Storage, options: ReadinessOptions = {}): { check: () => Promise<ReadinessResult> } {
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  type Attempt = { timedOut: boolean; result: Promise<ReadinessResult> };
  let active: Attempt | null = null;

  const start = (): Attempt => {
    const attempt = { timedOut: false } as Attempt;
    let resolveResult!: (result: ReadinessResult) => void;
    const result = new Promise<ReadinessResult>((resolve) => (resolveResult = resolve));
    attempt.result = result;
    let timer: NodeJS.Timeout | undefined;
    const read = Promise.resolve().then(() => storage.get("settings"));
    // Keep the read occupied until it actually settles, even after the timeout result was returned.
    void read.then(
      () => {
        if (timer) clearTimeout(timer);
        if (active === attempt) active = null;
        if (attempt.timedOut) return;
        resolveResult({ ok: true, storage: storage.kind });
      },
      (error: unknown) => {
        if (timer) clearTimeout(timer);
        if (active === attempt) active = null;
        if (attempt.timedOut) return;
        options.onFailure?.({ code: "storage_unavailable", error });
        resolveResult({ ok: false, storage: storage.kind, error: "storage_unavailable" });
      },
    );
    timer = setTimeout(() => {
      attempt.timedOut = true;
      const error = new Error(`storage readiness timed out after ${timeoutMs}ms`);
      options.onFailure?.({ code: "storage_timeout", error });
      resolveResult({ ok: false, storage: storage.kind, error: "storage_timeout" });
    }, timeoutMs);
    timer.unref?.();
    return attempt;
  };

  const timeoutResult = (): ReadinessResult => ({ ok: false, storage: storage.kind, error: "storage_timeout" });

  return {
    check() {
      if (!active) active = start();
      if (active.timedOut) return Promise.resolve(timeoutResult());
      return active.result;
    },
  };
}

/** Registers the unauthenticated `/readyz` probe with a generic body and no-store caching. */
export async function registerReadyzRoute(
  app: FastifyInstance,
  options: {
    storage: Storage;
    timeoutMs?: number;
    log?: (message: string, extra?: Record<string, unknown>) => void;
  },
): Promise<void> {
  const probe = createReadinessProbe(options.storage, {
    timeoutMs: options.timeoutMs,
    onFailure: ({ code, error }) => {
      options.log?.("readiness check failed", { code, storage: options.storage.kind, error: describeReadinessFailure(error) });
    },
  });
  app.get("/readyz", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    const result = await probe.check();
    return reply.code(result.ok ? 200 : 503).send(result);
  });
}
