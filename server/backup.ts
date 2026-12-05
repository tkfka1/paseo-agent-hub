import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Storage } from "./storage.js";

/** Storage keys that hold user data. The login token and session secrets are left out on purpose. */
const KEYS = ["hosts", "boards", "vapid", "push"] as const;
const FORMAT = "paseo-agent-hub-backup";

export interface Backup {
  format: typeof FORMAT;
  version: 1;
  createdAt: string;
  data: Partial<Record<(typeof KEYS)[number], unknown>>;
}

export async function exportBackup(storage: Storage): Promise<Backup> {
  const data: Backup["data"] = {};
  for (const key of KEYS) {
    const value = await storage.get(key);
    if (value !== undefined && value !== null) data[key] = value;
  }
  return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), data };
}

/** Writes every key present in the backup. Keys missing from it are left as they are. */
export async function importBackup(storage: Storage, input: unknown): Promise<string[]> {
  const backup = input as Partial<Backup> | null;
  if (!backup || backup.format !== FORMAT || backup.version !== 1 || typeof backup.data !== "object" || !backup.data)
    throw Object.assign(new Error("백업 파일이 아닙니다."), { statusCode: 400 });
  const data = backup.data as Record<string, unknown>;
  if (data.hosts !== undefined && !Array.isArray(data.hosts)) throw Object.assign(new Error("hosts 형식 오류"), { statusCode: 400 });
  if (data.boards !== undefined && (typeof data.boards !== "object" || !Array.isArray((data.boards as { groups?: unknown }).groups)))
    throw Object.assign(new Error("boards 형식 오류"), { statusCode: 400 });
  const written: string[] = [];
  for (const key of KEYS) {
    if (data[key] === undefined) continue;
    await storage.set(key, data[key]);
    written.push(key);
  }
  return written;
}

/**
 * Optional daily snapshot to a directory (HUB_BACKUP_DIR). Keeps the newest `keep` files.
 * Snapshots contain host passwords; keep the directory private.
 */
export function scheduleBackups(storage: Storage, dir: string, keep: number, log: (msg: string, extra?: object) => void): () => void {
  const run = async () => {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const backup = await exportBackup(storage);
      const name = `agent-hub-${backup.createdAt.slice(0, 10)}.json`;
      await writeFile(join(dir, name), JSON.stringify(backup, null, 2), { mode: 0o600 });
      const files = (await readdir(dir)).filter((f) => /^agent-hub-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      for (const old of files.slice(0, Math.max(0, files.length - keep))) await rm(join(dir, old));
    } catch (error) {
      log("backup failed", { error: (error as Error).message });
    }
  };
  void run();
  const timer = setInterval(run, 24 * 3600 * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
