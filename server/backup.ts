import { randomBytes, createHash } from "node:crypto";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { formatError, validateAutoLogEntry, validateAutoRuleStructure } from "./autoapprove.js";
import { syncDirectory, type Sealer, type Storage } from "./storage.js";

/** Storage keys that hold user data. The login token is left out on purpose. */
const KEYS = [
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
  "favoritesConfig",
  "controllerState",
  "automation",
  "automation-sent",
] as const;
type BackupKey = (typeof KEYS)[number];
const FORMAT = "paseo-agent-hub-backup";
const NAME = /^agent-hub-\d{4}-\d{2}-\d{2}\.json(\.enc)?$/;

interface Backup {
  format: typeof FORMAT;
  version: 1;
  createdAt: string;
  data: Partial<Record<BackupKey, unknown>>;
  /** Optional for old backups; new exports include it to detect corruption or edits. */
  checksum?: string;
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = stable((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export function checksumOf(data: Backup["data"]): string {
  return createHash("sha256").update(JSON.stringify(stable(data))).digest("hex");
}

interface S3Target {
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
  return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), data, checksum: checksumOf(data) };
}

/** Accepts a parsed backup, or the text of an encrypted one (`enc:v1:…`) when `sealer` holds the key. */
export function parseBackup(input: unknown, sealer: Sealer): Backup {
  let parsed = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(sealer.open(input.trim()));
    } catch (error) {
      throw backupError(`백업을 열 수 없습니다: ${formatError(error)}`);
    }
  }
  return validateBackup(parsed);
}

function backupError(message: string, statusCode = 400, code?: string): Error {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const plainObject = z.custom<Record<string, unknown>>(isPlainObject, { message: "객체여야 합니다" });
function objectOf<T extends z.ZodRawShape>(shape: T) {
  return plainObject.pipe(z.object(shape));
}
function mapOf<T extends z.ZodType>(value: T) {
  return plainObject.pipe(z.record(z.string(), value));
}
const id = z.string().min(1);

/** Shapes for every backed-up key, so a malformed file is rejected before any write. */
const schemas: Record<BackupKey, z.ZodType> = {
  hosts: z.array(
    objectOf({
      id,
      connection: z.string().min(1),
      label: z.string().optional(),
      enabled: z.boolean().optional(),
      createdAt: z.string().optional(),
    }),
  ),
  boards: objectOf({
    groups: z.array(objectOf({ id })),
    assign: mapOf(z.string()).optional(),
    notes: mapOf(z.string()).optional(),
    order: mapOf(z.array(z.string())).optional(),
    favorites: z.array(z.string()).optional(),
    controller: z.string().nullable().optional(),
    controllers: z.array(z.string()).optional(),
  }),
  vapid: objectOf({ publicKey: z.string().min(1), privateKey: z.string().min(1) }),
  push: z.array(objectOf({ endpoint: z.string().min(1) })),
  // Structural validation only: legacy policy-invalid rules restore successfully and are
  // sanitized/dropped with warnings by AutoApprover load instead of rejecting the whole backup.
  autoApprove: z.array(z.unknown()).superRefine((items, ctx) => {
    items.forEach((item, index) => {
      try {
        validateAutoRuleStructure(item);
      } catch (error) {
        ctx.addIssue({ code: "custom", message: formatError(error), path: [index] });
      }
    });
  }),
  autoApproveLog: z.array(z.unknown()).superRefine((items, ctx) => {
    items.forEach((item, index) => {
      try {
        validateAutoLogEntry(item);
      } catch (error) {
        ctx.addIssue({ code: "custom", message: formatError(error), path: [index] });
      }
    });
  }),
  settings: objectOf({
    notify: objectOf({
      permission: z.boolean().optional(),
      finished: z.boolean().optional(),
      error: z.boolean().optional(),
      updates: z.boolean().optional(),
    }).optional(),
  }),
  held: mapOf(z.array(objectOf({ id, text: z.string(), at: z.string() }))),
  scratch: objectOf({ text: z.string(), at: z.string().nullable().optional() }),
  turns: mapOf(objectOf({ startedAt: z.string(), endedAt: z.string() })),
  "records-notes": z.array(objectOf({ id, title: z.string().optional(), body: z.string().optional() })),
  "records-ideas": z.array(objectOf({ id, title: z.string().optional(), body: z.string().optional() })),
  "records-wiki": z.array(objectOf({ id, title: z.string().optional(), content: z.string().optional() })),
  "records-wiki-history": mapOf(z.array(objectOf({ at: z.string(), title: z.string(), tag: z.string(), content: z.string() }))),
  favoritesConfig: objectOf({
    notify: z.boolean().optional(),
    rules: z
      .array(objectOf({ id: z.string(), op: z.enum(["send", "stop", "permission", "*"]), agent: z.string(), from: z.string() }))
      .optional(),
    scopes: mapOf(objectOf({ wiki: z.array(z.string()) })).optional(),
    routes: z
      .array(
        objectOf({
          from: z.string(),
          to: z.string(),
          kinds: objectOf({ finished: z.boolean(), error: z.boolean(), permission: z.boolean() }),
        }),
      )
      .optional(),
  }),
  controllerState: objectOf({
    pending: z
      .array(objectOf({ id: z.string(), op: z.unknown(), summary: z.string(), at: z.string(), from: z.string() }))
      .optional(),
    log: z.array(objectOf({ at: z.string(), summary: z.string(), result: z.string(), from: z.string() })).optional(),
  }),
  automation: objectOf({
    usageAlert: objectOf({ enabled: z.boolean(), threshold: z.number() }).optional(),
    schedules: z
      .array(
        objectOf({
          id: z.string(),
          enabled: z.boolean(),
          agent: z.string(),
          text: z.string(),
          time: z.string(),
          days: z.array(z.number()),
          once: z.string().nullable().optional(),
          mode: z.enum(["queue", "steer", "interrupt"]),
          lastRun: z.string().nullable().optional(),
          lastResult: z.string().nullable().optional(),
        }),
      )
      .optional(),
    snippets: z.array(objectOf({ id: z.string(), title: z.string(), text: z.string() })).optional(),
    timeZone: z.string().optional(),
  }),
  "automation-sent": mapOf(z.string()),
};

function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
}

/** Validates the whole envelope and every present key's shape without transforming the stored values. */
export function validateBackup(input: unknown): Backup {
  if (!isPlainObject(input)) throw backupError("백업 파일이 아닙니다.");
  if (input.format !== FORMAT || input.version !== 1 || !isPlainObject(input.data))
    throw backupError("백업 파일이 아닙니다.");
  if (typeof input.createdAt !== "string" || !input.createdAt) throw backupError("백업 파일에 생성 시각이 없습니다.");
  const rawData = input.data;
  for (const key of Object.keys(rawData)) {
    if (!(KEYS as readonly string[]).includes(key)) throw backupError(`알 수 없는 백업 키: ${key}`);
    if (rawData[key] === null) throw backupError(`백업의 "${key}" 값은 null일 수 없습니다.`);
  }
  if (input.checksum !== undefined) {
    if (typeof input.checksum !== "string" || input.checksum !== checksumOf(rawData as Backup["data"]))
      throw backupError("백업 내용이 손상되었거나 변조되었습니다.", 400, "backup_corrupt");
  }
  const data: Backup["data"] = {};
  for (const key of KEYS) {
    const value = rawData[key];
    if (value === undefined) continue;
    const parsed = schemas[key].safeParse(value);
    if (!parsed.success) throw backupError(`백업의 "${key}" 형식이 올바르지 않습니다: ${issueText(parsed.error)}`);
    data[key] = value;
  }
  return {
    format: FORMAT,
    version: 1,
    createdAt: input.createdAt,
    data,
    ...(input.checksum !== undefined ? { checksum: input.checksum as string } : {}),
  };
}

/** Writes every key present in the backup transactionally (rolls back earlier keys on failure). */
export async function importBackup(storage: Storage, input: unknown): Promise<string[]> {
  const backup = validateBackup(input);
  const present = KEYS.filter((key) => backup.data[key] !== undefined);
  const previous = new Map<BackupKey, unknown>();
  for (const key of present) previous.set(key, await storage.get(key));
  const written: BackupKey[] = [];
  try {
    for (const key of present) {
      await storage.set(key, backup.data[key]);
      written.push(key);
    }
  } catch (error) {
    const rollbackErrors: string[] = [];
    for (const key of [...written].reverse()) {
      try {
        const old = previous.get(key);
        if (old === undefined) await storage.delete(key);
        else await storage.set(key, old);
      } catch (rollbackError) {
        rollbackErrors.push(`${key}: ${formatError(rollbackError)}`);
      }
    }
    if (rollbackErrors.length)
      throw Object.assign(backupError(`백업 복원을 되돌리지 못했습니다: ${formatError(error)} (rollback: ${rollbackErrors.join("; ")})`, 500), {
        cause: error,
      });
    throw error;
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
  const final = join(dir, name);
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let created = false;
  try {
    handle = await open(tmp, "wx", 0o600);
    created = true;
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, final);
    created = false;
    await syncDirectory(dir);
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (handle) await handle.close().catch((closeError) => cleanupErrors.push(closeError));
    if (created) await rm(tmp, { force: true }).catch((removeError) => cleanupErrors.push(removeError));
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], `backup write failed and temp cleanup also failed: ${formatError(error)}`);
    throw error;
  }
  const files = (await readdir(dir)).filter((f) => NAME.test(f)).sort();
  for (const old of files.slice(0, Math.max(0, files.length - keep))) await rm(join(dir, old));
}

let backupQueue: Promise<void> = Promise.resolve();

/** Runs one backup to every configured target. Encrypted with HUB_ENCRYPTION_KEY when it is set. */
export function runBackup(
  storage: Storage,
  sealer: Sealer,
  targets: { dir: string | null; s3: S3Target | null },
  keep: number,
): Promise<{ name: string; targets: string[] }> {
  // Serialize runs so a manual run and the daily schedule cannot prune each other's files or race writes.
  const run = backupQueue.then(() => runBackupOnce(storage, sealer, targets, keep));
  backupQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function runBackupOnce(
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

/** Daily backup, first run a minute after start. Cleanup stops timers and waits for an in-flight backup. */
export function scheduleBackups(run: () => Promise<unknown>, log: (msg: string, extra?: object) => void): () => Promise<void> {
  let inFlight: Promise<void> | null = null;
  const tick = () => {
    if (inFlight) return;
    const current = Promise.resolve()
      .then(run)
      .then(
        () => undefined,
        (error) => log("backup failed", { error: (error as Error).message }),
      )
      .finally(() => {
        if (inFlight === current) inFlight = null;
      });
    inFlight = current;
  };
  const first = setTimeout(tick, 60_000);
  const timer = setInterval(tick, 24 * 3600 * 1000);
  first.unref();
  timer.unref();
  return async () => {
    clearTimeout(first);
    clearInterval(timer);
    if (inFlight) await inFlight;
  };
}
