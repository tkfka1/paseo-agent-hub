/**
 * Copies the hub's state from one storage to another, e.g. files → PostgreSQL, Oracle → SQLite.
 *
 *   HUB_ENCRYPTION_KEY=… node dist-server/server/copy-storage.js --from <url|dir> --to <url|dir> [--force]
 *
 * A source or target that is not a URL is a data directory (file storage). Values are read with
 * HUB_ENCRYPTION_KEY and written sealed with the same key. Stop the hub first; without --force the
 * copy refuses a target that already has saved hosts.
 */
import { openStorage, type Storage } from "./storage.js";

/** Every key the hub writes; thumbnails are listed in `thumbs-index`. */
const STATE_KEYS = [
  "token",
  "hosts",
  "boards",
  "vapid",
  "push",
  "autoApprove",
  "autoApproveLog",
  "settings",
  "held",
  "scratch",
  "turns",
  "records-notes",
  "records-ideas",
  "records-wiki",
  "records-wiki-history",
  "thumbs-index",
  "favoritesConfig",
  "controllerState",
  "automation",
  "automation-sent",
  "auditLog",
];

export async function copyStorage(from: Storage, to: Storage, force = false): Promise<{ keys: number }> {
  if (!force && (await to.get("hosts")) !== undefined) throw new Error("The target already has saved hosts; pass --force to overwrite.");
  // Read everything first, so a source that cannot be read (wrong key, bad data) leaves the target untouched.
  const values = new Map<string, unknown>();
  const read = async (key: string) => {
    let value: unknown;
    try {
      value = await from.get(key);
    } catch (error) {
      throw new Error(`Could not read "${key}" from the source (${(error as Error).message}). Is HUB_ENCRYPTION_KEY the one the source was written with?`);
    }
    if (value !== undefined) values.set(key, value);
  };
  for (const key of STATE_KEYS) await read(key);
  for (const id of ((values.get("thumbs-index") as string[] | undefined) ?? [])) await read(`thumb-${id}`);
  for (const [key, value] of values) await to.set(key, value);
  return { keys: values.size };
}

const isUrl = (v: string) => /^[a-z][a-z0-9+]*:/i.test(v) && !/^[a-z]:[\\/]/i.test(v);
const open = (spec: string) =>
  openStorage({
    databaseUrl: isUrl(spec) ? spec : null,
    oracle: null,
    dataDir: spec,
    encryptionKey: process.env.HUB_ENCRYPTION_KEY?.trim() || null,
    log: (msg, extra) => console.error(msg, extra ?? ""),
    oracleKeepAliveMs: 24 * 3_600_000,
  });

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const fromSpec = arg("--from");
  const toSpec = arg("--to");
  if (!fromSpec || !toSpec) {
    console.error("usage: copy-storage --from <url|dir> --to <url|dir> [--force]");
    process.exit(2);
  }
  const from = await open(fromSpec);
  const to = await open(toSpec);
  try {
    const { keys } = await copyStorage(from, to, args.includes("--force"));
    console.log(`copied ${keys} keys from ${from.kind} to ${to.kind}`);
  } finally {
    await from.close();
    await to.close();
  }
}

if (process.argv[1]?.endsWith("copy-storage.js") || process.argv[1]?.endsWith("copy-storage.ts")) {
  main().catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
}
