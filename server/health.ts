import type { Storage } from "./storage.js";

/** Readiness: the hub can serve and its storage answers a small read. */
export async function readiness(storage: Storage): Promise<{ ok: true; storage: string } | { ok: false; storage: string; error: string }> {
  try {
    await storage.get("settings");
    return { ok: true, storage: storage.kind };
  } catch (error) {
    return { ok: false, storage: storage.kind, error: error instanceof Error ? error.message : String(error) };
  }
}
