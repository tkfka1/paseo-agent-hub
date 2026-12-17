/**
 * Restore drill: load a backup file into an in-memory database, re-export it, and compare.
 * Proves that a backup is readable and restorable without touching the live hub's data or writing
 * decrypted secrets to disk.
 *
 *   npm run drill:restore -- /path/to/agent-hub-YYYY-MM-DD.json[.enc]
 *
 * For an encrypted backup set HUB_ENCRYPTION_KEY to the same key the hub used.
 * This script needs dev dependencies (tsx); it is an operator/CI check, not part of the prod image.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { exportBackup, importValidatedBackup, parseBackup } from "../server/backup.ts";
import { openStorage, Sealer } from "../server/storage.ts";

const USAGE = "usage: npm run drill:restore -- <backup file> (set HUB_ENCRYPTION_KEY for .enc backups)";

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}
const startedAt = performance.now();

async function main(argv: string[]): Promise<number> {
  const file = argv[0];
  if (argv.length > 1) {
    console.error(`unexpected argument: ${argv[1]}\n${USAGE}`);
    return 2;
  }
  if (file === "--help" || file === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (!file) {
    console.error(USAGE);
    return 1;
  }
  const text = await readFile(file, "utf8");
  const sealer = new Sealer(process.env.HUB_ENCRYPTION_KEY?.trim() || null);
  const backup = parseBackup(text, sealer);
  const target = await openStorage({ databaseUrl: "sqlite::memory:", oracle: null, dataDir: "", encryptionKey: null, log: () => {} });
  try {
    const written = await importValidatedBackup(target, backup);
    const expectedKeys = Object.keys(backup.data).sort();
    const writtenKeys = [...written].sort();
    assert.deepEqual(writtenKeys, expectedKeys, `restored keys differ (expected: ${expectedKeys.join(", ") || "none"}; wrote: ${writtenKeys.join(", ") || "none"})`);
    const restored = await exportBackup(target);
    const restoredKeys = Object.keys(restored.data).sort();
    assert.deepEqual(restoredKeys, expectedKeys, `re-exported keys differ (expected: ${expectedKeys.join(", ") || "none"}; got: ${restoredKeys.join(", ") || "none"})`);
    for (const key of expectedKeys) {
      assert.deepEqual(
        restored.data[key as keyof typeof restored.data],
        backup.data[key as keyof typeof backup.data],
        `restored value differs for "${key}"`,
      );
    }
    assert.equal(await target.get("token"), undefined, "the login token must not be present in a backup");
    console.log(`restore drill OK: ${written.length} key(s) restored (${written.join(", ")}) in ${Math.round(performance.now() - startedAt)} ms`);
    return 0;
  } finally {
    await target.close();
  }
}

if (process.argv[1]?.endsWith("restore-drill.ts") || process.argv[1]?.endsWith("restore-drill.js")) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(errorMessage(error));
      process.exitCode = 1;
    },
  );
}
