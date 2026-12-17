/**
 * Restore drill: load a backup file into a throwaway data directory, re-export it, and compare.
 * Proves that a backup is readable and restorable without touching the live hub's data.
 *
 *   npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json[.enc]
 *
 * For an encrypted backup set HUB_ENCRYPTION_KEY to the same key the hub used.
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportBackup, importBackup, parseBackup } from "../server/backup.ts";
import { openStorage, Sealer } from "../server/storage.ts";

const file = process.argv[2];
if (!file || file === "--help" || file === "-h") {
  console.error("usage: npm run drill:restore -- <backup file> (set HUB_ENCRYPTION_KEY for .enc backups)");
  process.exit(file ? 0 : 1);
}
const startedAt = performance.now();

const text = await readFile(file, "utf8");
let input: unknown;
try {
  input = JSON.parse(text);
} catch {
  input = text; // encrypted backup: enc:v1:<base64>
}
const sealer = new Sealer(process.env.HUB_ENCRYPTION_KEY || null);
const parsed = parseBackup(input, sealer) as { format?: unknown; version?: unknown; data?: Record<string, unknown> };
const dir = await mkdtemp(join(tmpdir(), "hub-restore-drill-"));
try {
  const target = await openStorage({ databaseUrl: null, oracle: null, dataDir: dir, encryptionKey: null, log: () => {} });
  try {
    const written = await importBackup(target, parsed);
    const restored = await exportBackup(target);
    const expected = parsed.data ?? {};
    for (const key of Object.keys(expected)) {
      assert.deepEqual(restored.data[key as keyof typeof restored.data], expected[key], `restored value differs for "${key}"`);
    }
    assert.equal(await target.get("token"), undefined, "the login token must not be present in a backup");
    console.log(`restore drill OK: ${written.length} key(s) restored (${written.join(", ")}) in ${Math.round(performance.now() - startedAt)} ms`);
  } finally {
    await target.close();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
