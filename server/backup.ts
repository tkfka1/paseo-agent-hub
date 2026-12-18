import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { formatError, validateAutoLogEntry, validateAutoRuleStructure } from "./autoapprove.js";
import { isCommittedWriteError, syncDirectory, type Sealer, type Storage } from "./storage.js";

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
  return { format: FORMAT, version: 1, createdAt: new Date().toISOString(), data };
}

/** Accepts a parsed backup, or the text of an encrypted one (`enc:v1:…`) when `sealer` holds the key. */
export function parseBackup(input: unknown, sealer: Sealer): Backup {
  let parsed = input;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(sealer.open(input.trim()));
    } catch {
      // Do not include parser/decryptor error text: JSON.parse errors quote a prefix of the
      // input, which may itself be secret material in a malformed upload.
      throw backupError("백업을 열 수 없습니다.");
    }
  }
  return validateBackup(parsed);
}

function backupError(message: string, statusCode = 400): Error {
  return Object.assign(new Error(message), { statusCode });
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

/** Field names defined by the backup schemas. Any other string path segment is an untrusted map key. */
const KNOWN_FIELDS = new Set([
  "id",
  "connection",
  "label",
  "enabled",
  "createdAt",
  "groups",
  "assign",
  "notes",
  "order",
  "favorites",
  "controller",
  "controllers",
  "publicKey",
  "privateKey",
  "endpoint",
  "notify",
  "permission",
  "finished",
  "error",
  "updates",
  "text",
  "at",
  "startedAt",
  "endedAt",
  "title",
  "body",
  "content",
  "tag",
  "rules",
  "op",
  "agent",
  "from",
  "scopes",
  "wiki",
  "routes",
  "to",
  "kinds",
  "pending",
  "summary",
  "log",
  "result",
  "usageAlert",
  "threshold",
  "schedules",
  "time",
  "days",
  "once",
  "mode",
  "lastRun",
  "lastResult",
  "snippets",
  "timeZone",
  "type",
  "scope",
  "tool",
  "commandPrefix",
  "hostId",
  "agentId",
  "ruleId",
  "agentTitle",
]);

function safeIssuePath(path: readonly PropertyKey[]): string {
  if (!path.length) return "root";
  return path
    .map((segment) => {
      if (typeof segment === "number") return String(segment);
      if (typeof segment === "string" && KNOWN_FIELDS.has(segment)) return segment;
      return "[key]";
    })
    .join(".");
}

function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => `${safeIssuePath(issue.path)}: ${issue.message}`).join("; ");
}

/** Validates the whole envelope and every present key's shape without transforming the stored values. */
export function validateBackup(input: unknown): Backup {
  if (!isPlainObject(input)) throw backupError("백업 파일이 아닙니다.");
  if (input.format !== FORMAT || input.version !== 1 || !isPlainObject(input.data))
    throw backupError("백업 파일이 아닙니다.");
  if (typeof input.createdAt !== "string" || !input.createdAt) throw backupError("백업 파일에 생성 시각이 없습니다.");
  const rawData = input.data;
  for (const key of Object.keys(rawData)) {
    if (!(KEYS as readonly string[]).includes(key)) throw backupError("알 수 없는 백업 키가 있습니다.");
    if (rawData[key] === null) throw backupError(`백업의 "${key}" 값은 null일 수 없습니다.`);
  }
  const data: Backup["data"] = {};
  for (const key of KEYS) {
    const value = rawData[key];
    if (value === undefined) continue;
    const parsed = schemas[key].safeParse(value);
    if (!parsed.success) throw backupError(`백업의 "${key}" 형식이 올바르지 않습니다: ${issueText(parsed.error)}`);
    data[key] = value;
  }
  return { format: FORMAT, version: 1, createdAt: input.createdAt, data };
}

export interface BackupImport {
  written: string[];
  /** Values of the keys present in the backup before the import; used to roll the import back. */
  previous: Map<string, unknown>;
}

export interface RollbackReport {
  errors: string[];
  /** Keys whose rollback write/delete failed non-committed and may still hold imported values. */
  failedKeys: string[];
}

export interface BackupRollbackError extends Error {
  rollbackFailed: true;
  rollbackErrors: string[];
  possiblyModifiedKeys: string[];
  cause?: unknown;
}

async function rollbackEntries(storage: Storage, entries: Array<[string, unknown]>): Promise<RollbackReport> {
  const errors: string[] = [];
  const failedKeys: string[] = [];
  for (const [key, old] of entries) {
    try {
      if (old === undefined) await storage.delete(key);
      else await storage.set(key, old);
    } catch (rollbackError) {
      // A committed rollback write/delete already changed the key despite the sync failure.
      if (!isCommittedWriteError(rollbackError)) {
        errors.push(`${key}: ${formatError(rollbackError)}`);
        failedKeys.push(key);
      }
    }
  }
  return { errors, failedKeys };
}

/** Reverts every key from an earlier import to the values captured before it. */
export async function rollbackImportedKeys(storage: Storage, previous: ReadonlyMap<string, unknown>): Promise<string[]> {
  return (await rollbackImportedKeysDetailed(storage, previous)).errors;
}

/** Reverts imported keys and reports both the errors and the keys that may still be modified. */
export async function rollbackImportedKeysDetailed(storage: Storage, previous: ReadonlyMap<string, unknown>): Promise<RollbackReport> {
  return rollbackEntries(storage, [...previous.entries()].reverse());
}

/** Writes every key present in the backup transactionally (rolls back earlier keys on failure). */
export async function importBackupWithPrevious(storage: Storage, input: unknown): Promise<BackupImport> {
  const backup = validateBackup(input);
  const present = KEYS.filter((key) => backup.data[key] !== undefined);
  const previous = new Map<BackupKey, unknown>();
  for (const key of present) previous.set(key, await storage.get(key));
  const written: BackupKey[] = [];
  try {
    for (const key of present) {
      try {
        await storage.set(key, backup.data[key]);
      } catch (error) {
        // A committed write (rename succeeded, directory sync failed) did change this key, so
        // rollback must include it rather than leaving a partially restored backup behind.
        if (isCommittedWriteError(error)) written.push(key);
        throw error;
      }
      written.push(key);
    }
  } catch (error) {
    const rollback = await rollbackEntries(
      storage,
      [...written].reverse().map((key): [string, unknown] => [key, previous.get(key)]),
    );
    if (rollback.errors.length) {
      const failure: BackupRollbackError = Object.assign(
        backupError(`백업 복원을 되돌리지 못했습니다: ${formatError(error)} (rollback: ${rollback.errors.join("; ")})`, 500),
        {
          cause: error,
          rollbackFailed: true as const,
          rollbackErrors: rollback.errors,
          possiblyModifiedKeys: rollback.failedKeys,
        },
      );
      throw failure;
    }
    throw error;
  }
  return { written, previous };
}

/** Writes every key present in the backup transactionally (rolls back earlier keys on failure). */
export async function importBackup(storage: Storage, input: unknown): Promise<string[]> {
  return (await importBackupWithPrevious(storage, input)).written;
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

async function writeDir(dir: string, name: string, body: string, keep: number): Promise<string[]> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const final = join(dir, name);
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  let created = false;
  const warnings: string[] = [];
  try {
    handle = await open(tmp, "wx", 0o600);
    created = true;
    await handle.writeFile(body, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(tmp, final);
    created = false;
    try {
      await syncDirectory(dir);
    } catch (error) {
      // The backup file is already in place; report the durability warning without claiming no file exists.
      warnings.push(`backup file "${final}" was written but directory sync failed: ${formatError(error)}`);
    }
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (handle) await handle.close().catch((closeError) => cleanupErrors.push(closeError));
    if (created) await rm(tmp, { force: true }).catch((removeError) => cleanupErrors.push(removeError));
    if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], `backup write failed and temp cleanup also failed: ${formatError(error)}`);
    throw error;
  }
  const files = (await readdir(dir)).filter((f) => NAME.test(f)).sort();
  for (const old of files.slice(0, Math.max(0, files.length - keep))) await rm(join(dir, old));
  return warnings;
}

let backupQueue: Promise<void> = Promise.resolve();

/** Runs one backup to every configured target. Encrypted with HUB_ENCRYPTION_KEY when it is set. */
export function runBackup(
  storage: Storage,
  sealer: Sealer,
  targets: { dir: string | null; s3: S3Target | null },
  keep: number,
): Promise<{ name: string; targets: string[]; warnings: string[] }> {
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
): Promise<{ name: string; targets: string[]; warnings: string[] }> {
  const backup = await exportBackup(storage);
  const plain = JSON.stringify(backup, null, 2);
  const sealed = sealer.seal(plain);
  const name = `agent-hub-${backup.createdAt.slice(0, 10)}.json${sealed === plain ? "" : ".enc"}`;
  const done: string[] = [];
  const warnings: string[] = [];
  if (targets.dir) {
    warnings.push(...(await writeDir(targets.dir, name, sealed, keep)));
    done.push("dir");
  }
  if (targets.s3) {
    await uploadS3(targets.s3, name, sealed, keep);
    done.push("s3");
  }
  return { name, targets: done, warnings };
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
