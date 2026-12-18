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

export interface Backup {
  format: typeof FORMAT;
  version: 1;
  createdAt: string;
  data: Partial<Record<BackupKey, unknown>>;
  /** Optional for old backups; new exports include it to detect accidental corruption or unsophisticated edits. */
  checksum?: string;
}

const MAX_CANONICAL_DEPTH = 100;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;

function invalidBackupData(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400, code: "backup_invalid_data" });
}

function ownDescriptor(object: object, key: string): PropertyDescriptor | undefined {
  try {
    return Object.getOwnPropertyDescriptor(object, key);
  } catch (error) {
    throw invalidBackupData(`백업 데이터 객체를 읽을 수 없습니다: ${formatError(error)}`);
  }
}

function ownKeys(object: object): string[] {
  try {
    return Object.keys(object);
  } catch (error) {
    throw invalidBackupData(`백업 데이터 키를 읽을 수 없습니다: ${formatError(error)}`);
  }
}

function prototypeOf(object: object): object | null {
  try {
    return Object.getPrototypeOf(object);
  } catch (error) {
    throw invalidBackupData(`백업 데이터 프로토타입을 읽을 수 없습니다: ${formatError(error)}`);
  }
}

/** Builds a deterministic JSON-safe tree; rejects values whose JSON meaning is ambiguous or unsafe. */
function canonicalize(value: unknown, depth: number, stack: Set<object>): unknown {
  if (depth > MAX_CANONICAL_DEPTH) throw invalidBackupData(`백업 데이터 중첩 깊이가 너무 깊습니다(최대 ${MAX_CANONICAL_DEPTH}).`);
  if (value === null) return null;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") {
    if (!Number.isFinite(value as number)) throw invalidBackupData("백업 데이터에 NaN/Infinity 숫자가 있습니다.");
    return Object.is(value, -0) ? 0 : value;
  }
  if (kind !== "object") throw invalidBackupData(`백업 데이터에 JSON으로 표현할 수 없는 값이 있습니다: ${kind}`);
  const object = value as object;
  if (stack.has(object)) throw invalidBackupData("백업 데이터에 순환 참조가 있습니다.");
  stack.add(object);
  try {
    if (Array.isArray(object)) {
      const lengthDescriptor = ownDescriptor(object, "length");
      const length = lengthDescriptor && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) throw invalidBackupData("백업 데이터 배열 길이가 올바르지 않습니다.");
      const out: unknown[] = [];
      for (let index = 0; index < length; index++) {
        const descriptor = ownDescriptor(object, String(index));
        if (!descriptor) throw invalidBackupData("백업 데이터 배열에 비어 있는 요소가 있습니다.");
        if (!("value" in descriptor)) throw invalidBackupData("백업 데이터에 접근자 속성은 허용되지 않습니다.");
        out.push(canonicalize(descriptor.value, depth + 1, stack));
      }
      return out;
    }
    const prototype = prototypeOf(object);
    if (prototype !== Object.prototype && prototype !== null) throw invalidBackupData("백업 데이터에는 일반 JSON 객체만 허용됩니다.");
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of ownKeys(object).sort()) {
      const descriptor = ownDescriptor(object, key);
      if (!descriptor) throw invalidBackupData(`백업 데이터 속성 "${key}"을 읽을 수 없습니다.`);
      if (!("value" in descriptor)) throw invalidBackupData(`백업 데이터에 접근자 속성은 허용되지 않습니다: "${key}"`);
      // null-prototype output plus defineProperty keeps own "__proto__" keys instead of dropping them via a setter.
      Object.defineProperty(out, key, {
        value: canonicalize(descriptor.value, depth + 1, stack),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    stack.delete(object);
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, 0, new Set<object>()));
}

export function checksumOf(data: Backup["data"]): string {
  return createHash("sha256").update(canonicalJson(data)).digest("hex");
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
    } catch {
      // Do not include parser/decryptor error text: JSON.parse errors quote a prefix of the
      // input, which may itself be secret material in a malformed upload.
      throw backupError("백업을 열 수 없습니다.");
    }
  }
  return validateBackup(parsed);
}

function backupError(message: string, statusCode = 400, code?: string): Error {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
};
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

function ownField(object: Record<string, unknown>, key: string): unknown {
  const descriptor = ownDescriptor(object, key);
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) throw backupError("백업 파일에 접근자 속성은 허용되지 않습니다.");
  return descriptor.value;
}

/** Validates the whole envelope and every present key's shape without transforming the stored values. */
export function validateBackup(input: unknown): Backup {
  if (!isPlainObject(input)) throw backupError("백업 파일이 아닙니다.");
  const format = ownField(input, "format");
  const version = ownField(input, "version");
  const rawData = ownField(input, "data");
  if (format !== FORMAT || version !== 1 || !isPlainObject(rawData)) throw backupError("백업 파일이 아닙니다.");
  const createdAt = ownField(input, "createdAt");
  if (typeof createdAt !== "string" || !createdAt) throw backupError("백업 파일에 생성 시각이 없습니다.");
  const checksum = ownField(input, "checksum");
  // Validate canonicalizability once, then check the checksum before key/schema checks so a corrupt
  // payload is consistently reported as backup_corrupt rather than an incidental shape error.
  if (checksum !== undefined && typeof checksum !== "string") throw backupError("백업 내용이 손상되었거나 체크섬과 일치하지 않습니다.", 400, "backup_corrupt");
  const canonical = canonicalJson(rawData);
  if (checksum !== undefined) {
    if (!CHECKSUM_PATTERN.test(checksum) || checksum !== createHash("sha256").update(canonical).digest("hex"))
      throw backupError("백업 내용이 손상되었거나 체크섬과 일치하지 않습니다.", 400, "backup_corrupt");
  }
  for (const key of Object.keys(rawData)) {
    if (!(KEYS as readonly string[]).includes(key)) throw backupError("알 수 없는 백업 키가 있습니다.");
    if (ownField(rawData, key) === null) throw backupError(`백업의 "${key}" 값은 null일 수 없습니다.`);
  }
  const data: Backup["data"] = {};
  for (const key of KEYS) {
    const value = ownField(rawData, key);
    if (value === undefined) continue;
    const parsed = schemas[key].safeParse(value);
    if (!parsed.success) throw backupError(`백업의 "${key}" 형식이 올바르지 않습니다: ${issueText(parsed.error)}`);
    data[key] = value;
  }
  return {
    format: FORMAT,
    version: 1,
    createdAt,
    data,
    ...(checksum !== undefined ? { checksum } : {}),
  };
}

function isCommittedError(error: unknown, seen = new Set<unknown>()): boolean {
  if (typeof error !== "object" || error === null || seen.has(error)) return false;
  seen.add(error);
  const record = error as { committed?: unknown; cause?: unknown; errors?: unknown };
  try {
    if (record.committed === true) return true;
  } catch {
    return false;
  }
  try {
    if (Array.isArray(record.errors) && record.errors.some((item) => isCommittedError(item, seen))) return true;
    return record.cause !== undefined && isCommittedError(record.cause, seen);
  } catch {
    return false;
  }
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
  /** Per-key rollback failures used to build the structured rollback error. */
  failures: RollbackFailure[];
}

export interface BackupRollbackError extends Error {
  rollbackFailed: true;
  rollbackErrors: string[];
  possiblyModifiedKeys: string[];
  failedKeys?: string[];
  rollbackFailures?: Array<{ key: string; error: string }>;
  detail?: Record<string, unknown>;
  originalCode?: string;
  originalStatusCode?: number;
  code?: string;
  statusCode?: number;
  cause?: unknown;
}

export interface RollbackFailure {
  key: string;
  error: string;
}

export function rollbackFailedError(primary: unknown, failures: RollbackFailure[]): Error {
  const primaryRecord = typeof primary === "object" && primary !== null ? (primary as { statusCode?: unknown; code?: unknown }) : undefined;
  const originalStatusCode = typeof primaryRecord?.statusCode === "number" ? primaryRecord.statusCode : undefined;
  const originalCode = typeof primaryRecord?.code === "string" ? primaryRecord.code : undefined;
  const failedKeys = failures.map(({ key }) => key);
  const rollbackErrors = failures.map(({ key, error }) => `${key}: ${error}`);
  const details = {
    rollbackFailed: true,
    failedKeys,
    rollbackFailures: failures,
    ...(originalCode !== undefined ? { originalCode } : {}),
    ...(originalStatusCode !== undefined ? { originalStatusCode } : {}),
  };
  const error = backupError(
    `백업 복원을 되돌리지 못했습니다: ${formatError(primary)} (rollback: ${rollbackErrors.join("; ")})`,
    originalStatusCode ?? 500,
    "restore_rollback_failed",
  );
  return Object.assign(error, {
    cause: primary,
    rollbackErrors,
    possiblyModifiedKeys: failedKeys,
    ...details,
    detail: details,
  });
}

async function rollbackEntries(storage: Storage, entries: Array<[string, unknown]>): Promise<RollbackReport> {
  const failures: RollbackFailure[] = [];
  for (const [key, old] of entries) {
    try {
      if (old === undefined) await storage.delete(key);
      else await storage.set(key, old);
    } catch (rollbackError) {
      // A committed rollback write/delete already changed the key despite the sync failure.
      if (!isCommittedError(rollbackError)) failures.push({ key, error: formatError(rollbackError) });
    }
  }
  return {
    errors: failures.map(({ key, error }) => `${key}: ${error}`),
    failedKeys: failures.map(({ key }) => key),
    failures,
  };
}

/** Reverts every key from an earlier import to the values captured before it. */
export async function rollbackImportedKeys(storage: Storage, previous: ReadonlyMap<string, unknown>): Promise<string[]> {
  return (await rollbackImportedKeysDetailed(storage, previous)).errors;
}

/** Reverts imported keys and reports both the errors and the keys that may still be modified. */
export async function rollbackImportedKeysDetailed(storage: Storage, previous: ReadonlyMap<string, unknown>): Promise<RollbackReport> {
  return rollbackEntries(storage, [...previous.entries()].reverse());
}

async function importValidatedBackupWithPrevious(storage: Storage, backup: Backup): Promise<BackupImport> {
  const present = KEYS.filter((key) => backup.data[key] !== undefined);
  const previous = new Map<BackupKey, unknown>();
  for (const key of present) previous.set(key, await storage.get(key));
  const written: BackupKey[] = [];
  let currentKey: BackupKey | undefined;
  try {
    for (const key of present) {
      currentKey = key;
      await storage.set(key, backup.data[key]);
      written.push(key);
      currentKey = undefined;
    }
  } catch (error) {
    const rollbackKeys = [...written];
    // FileStorage.set may throw after rename committed (directory fsync failure); roll that key back too.
    if (currentKey !== undefined && !rollbackKeys.includes(currentKey) && isCommittedError(error)) rollbackKeys.push(currentKey);
    const rollbackErrors: RollbackFailure[] = [];
    for (const key of rollbackKeys.reverse()) {
      try {
        const old = previous.get(key);
        if (old === undefined) await storage.delete(key);
        else await storage.set(key, old);
      } catch (rollbackError) {
        // A committed rollback operation already restored/removed the key even though it reported an error.
        if (isCommittedError(rollbackError)) continue;
        rollbackErrors.push({ key, error: formatError(rollbackError) });
      }
    }
    if (rollbackErrors.length) throw rollbackFailedError(error, rollbackErrors);
    throw error;
  }
  return { written, previous };
}

/** Writes a previously validated backup transactionally (rolls back earlier keys on failure). */
export async function importValidatedBackup(storage: Storage, backup: Backup): Promise<string[]> {
  return (await importValidatedBackupWithPrevious(storage, backup)).written;
}

/** Writes every key present in the backup transactionally and returns the pre-import snapshot. */
export async function importBackupWithPrevious(storage: Storage, input: unknown): Promise<BackupImport> {
  return importValidatedBackupWithPrevious(storage, validateBackup(input));
}

/** Writes every key present in the backup transactionally (rolls back earlier keys on failure). */
export async function importBackup(storage: Storage, input: unknown): Promise<string[]> {
  return importValidatedBackup(storage, validateBackup(input));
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
