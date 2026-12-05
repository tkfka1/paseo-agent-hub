import type { Storage } from "../server/storage.ts";

export function memoryStorage(): Storage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    kind: "memory",
    data,
    get: async <T>(key: string) => (data.has(key) ? (structuredClone(data.get(key)) as T) : undefined),
    set: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
    close: async () => {},
  } as Storage & { data: Map<string, unknown> };
}
