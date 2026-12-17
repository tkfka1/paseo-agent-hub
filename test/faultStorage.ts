import type { Storage } from "../server/storage.ts";

/**
 * Test-only Storage wrapper: lets a test make a chosen get/set call fail, to exercise the
 * error paths that real files, databases and disks produce.
 */
export function faultyStorage(
  inner: Storage,
  faults: {
    get?: (key: string, attempt: number) => boolean | Error;
    set?: (key: string, value: unknown, attempt: number) => boolean | Error;
  } = {},
): Storage {
  const gets = new Map<string, number>();
  const sets = new Map<string, number>();
  const maybeThrow = (fault: boolean | Error | undefined, fallback: string) => {
    if (!fault) return;
    throw fault instanceof Error ? fault : new Error(fallback);
  };
  return {
    kind: `${inner.kind}+faulty`,
    async get<T>(key: string): Promise<T | undefined> {
      const attempt = (gets.get(key) ?? 0) + 1;
      gets.set(key, attempt);
      maybeThrow(faults.get?.(key, attempt), `injected get failure for ${key}`);
      return inner.get<T>(key);
    },
    async set(key: string, value: unknown): Promise<void> {
      const attempt = (sets.get(key) ?? 0) + 1;
      sets.set(key, attempt);
      maybeThrow(faults.set?.(key, value, attempt), `injected set failure for ${key}`);
      return inner.set(key, value);
    },
    close: () => inner.close(),
  };
}
