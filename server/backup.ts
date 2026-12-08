import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Sealer, Storage } from "./storage.js";

/** Storage keys that hold user data. The login token is left out on purpose. */
const KEYS = ["hosts", "boards", "vapid", "push", "autoApprove", "settings", "held", "scratch", "turns", "records-notes", "records-ideas", "records-wiki", "records-wiki-history", "favoritesConfig", "controllerState", "automation"] as const;
const FORMAT = "paseo-agent-hub-backup";
const NAME = /^agent-hub-\d{4}-\d{2}-\d{2}\.json(\.enc)?$/;

export interface Backup {
  format: typeof FORMAT;
  version: 1;
  createdAt: string;
  data: Partial<Record<(typeof KEYS)[number], unknown>>;
}

export interface S3Target {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export async function exportBackup(storage: Storage): Promise<Backup> {
  const data: Backup["data"] = {};
  for (const key of KEYS) {
    const value = await storage.get(key);
    if (value !== undefined && value !== null) data[key] = value;
  }
  return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), data };
}

/** Accepts a parsed backup, or the text of an encrypted one (`enc:v1:…`) when `sealer` holds the key. */
export function parseBackup(input: unknown, sealer: Sealer): unknown {
  if (typeof input === "string") {
    try {
      return JSON.parse(sealer.open(input.trim()));
    } catch (error) {
      throw Object.assign(new Error(`백업을 열 수 없습니다: ${(error as Error).message}`), { statusCode: 400 });
    }
  }
  return input;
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

async function s3Client(target: S3Target) {
  const { S3Client } = await import("@aws-sdk/client-s3");
  return new S3Client({
    endpoint: target.endpoint,
    region: target.region,
    forcePathStyle: true,
    credentials: { accessKeyId: target.accessKeyId, secretAccessKey: target.secretAccessKey },
    // S3-compatible stores (OCI, MinIO, R2) reject the newer default checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
  });
}

async function uploadS3(target: S3Target, name: string, body: string, keep: number): Promise<void> {
  const { PutObjectCommand, ListObjectsV2Command, DeleteObjectCommand } = await import("@aws-sdk/client-s3");
  const client = await s3Client(target);
  try {
    await client.send(new PutObjectCommand({ Bucket: target.bucket, Key: target.prefix + name, Body: body, ContentType: "application/octet-stream" }));
    const names: string[] = [];
    let token: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({ Bucket: target.bucket, Prefix: target.prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key && NAME.test(o.Key.slice(target.prefix.length))) names.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    names.sort();
    for (const key of names.slice(0, Math.max(0, names.length - keep))) await client.send(new DeleteObjectCommand({ Bucket: target.bucket, Key: key }));
  } finally {
    client.destroy();
  }
}

async function writeDir(dir: string, name: string, body: string, keep: number): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, name), body, { mode: 0o600 });
  const files = (await readdir(dir)).filter((f) => NAME.test(f)).sort();
  for (const old of files.slice(0, Math.max(0, files.length - keep))) await rm(join(dir, old));
}

/** Runs one backup to every configured target. Encrypted with HUB_ENCRYPTION_KEY when it is set. */
export async function runBackup(
  storage: Storage,
  sealer: Sealer,
  targets: { dir: string | null; s3: S3Target | null },
  keep: number,
): Promise<{ name: string; targets: string[] }> {
  const backup = await exportBackup(storage);
  const plain = JSON.stringify(backup, null, 2);
  const sealed = sealer.seal(plain);
  const name = `agent-hub-${backup.createdAt.slice(0, 10)}.json${sealed === plain ? "" : ".enc"}`;
  const done: string[] = [];
  if (targets.dir) {
    await writeDir(targets.dir, name, sealed, keep);
    done.push("dir");
  }
  if (targets.s3) {
    await uploadS3(targets.s3, name, sealed, keep);
    done.push("s3");
  }
  return { name, targets: done };
}

/** Daily backup, first run a minute after start. */
export function scheduleBackups(run: () => Promise<unknown>, log: (msg: string, extra?: object) => void): () => void {
  const tick = () => run().catch((error) => log("backup failed", { error: (error as Error).message }));
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, 24 * 3600 * 1000);
  first.unref();
  timer.unref();
  return () => (clearTimeout(first), clearInterval(timer));
}
