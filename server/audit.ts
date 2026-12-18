import { randomUUID } from "node:crypto";
import type { Storage } from "./storage.js";

/**
 * Persistent audit trail for sensitive changes: login, account/passkeys, host changes,
 * auto-approve rules and approvals, backup runs/restores, permission responses, and tool installs.
 * Kept in memory and flushed to storage (debounced); never stores passwords, tokens or connection strings.
 */
export interface AuditEntry {
  id: string;
  at: string;
  action: string;
  actor: string;
  ip?: string;
  detail?: Record<string, unknown>;
}

export interface AuditRecordInput {
  action: string;
  actor?: string;
  ip?: string;
  detail?: Record<string, unknown>;
}

export const AUDIT_KEY = "auditLog";
export const AUDIT_LIMIT = 1000;
const REDACTED = "[redacted]";
const MAX_STRING = 300;
const MAX_ARRAY = 50;
const MAX_KEYS = 100;
const MAX_DEPTH = 5;
/** Key names whose values are never written to the audit trail. */
const SENSITIVE_KEY =
  /token|password|passwd|pwd|secret|authorization|cookie|connection|api[-_]?key|access[-_]?key|secret[-_]?key|credential|private[-_]?key|passphrase|dsn|bearer|session|url|(^|[_.-])auth($|[_.-])/i;

/** A Bearer/Basic token or credential embedded in free text. */
const VALUE_SECRET_PATTERNS: Array<[RegExp, string]> = [
  // scheme://userinfo@host (connection URLs and DSNs)
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/gi, `$1${REDACTED}@`],
  // Authorization header values in free text (any non-empty credential, even short ones)
  [/\b(Bearer|Basic)\s+[^\s,;"'<>)\]}]+/gi, `$1 ${REDACTED}`],
  // key=value / key: value secrets (query strings, env-like strings, JDBC options).
  // `_`, `-`, and start-of-string count as separators so client_secret/access_token match.
  [
    /(?<![A-Za-z0-9])(password|passwd|pwd|token|secret[_-]?key|client[_-]?secret|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|access[_-]?key|private[_-]?key|bearer|credential|authorization|auth|dsn|connection|session|cookie)(?![A-Za-z0-9])(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,\]]+)/gi,
    `$1$2${REDACTED}`,
  ],
  // command-line flags such as --token secret or --client-secret secret
  [
    /(^|[\s"'=])(--?(?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|token|secret[_-]?key|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth|credential|bearer)\s+)(?:"[^"]*"|'[^']*'|[^\s&;]+)/gi,
    `$1$2${REDACTED}`,
  ],
  // common token shapes (API keys, GitHub tokens, Slack tokens, JWTs)
  [/\b(?:sk|pk|ghp|gho|ghu|ghs|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
];

function clip(raw: string, max: number): string {
  if (raw.length <= max) return raw;
  let end = max;
  const code = raw.charCodeAt(end - 1);
  // Do not leave a lone high surrogate at the cut.
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${raw.slice(0, end)}…`;
}

function redactString(value: string): string {
  // Bound regex work on very large values before storing only the prefix.
  let out = value.length > 4000 ? value.slice(0, 4000) : value;
  for (const [pattern, replacement] of VALUE_SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return clip(out, MAX_STRING);
}

function safeErrorText(error: unknown): string {
  try {
    if (error instanceof Error) return redactString(error.message || error.name);
    if (typeof error === "string") return redactString(error);
    return redactString(String(error));
  } catch {
    return "non-printable error";
  }
}

type ReadResult = { ok: true; value: unknown } | { ok: false };

function readOwn(object: object, key: string): ReadResult {
  try {
    return { ok: true, value: (object as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

/** Copies an arbitrary detail value into JSON-safe data, redacting key names and value patterns. */
function scrub(value: unknown, depth = 0, seen = new Set<object>()): unknown {
  if (depth > MAX_DEPTH) return "[depth]";
  if (value === null) return null;
  const kind = typeof value;
  if (kind === "string") return redactString(value as string);
  if (kind === "number") return Number.isFinite(value as number) ? value : String(value);
  if (kind === "boolean") return value;
  if (kind === "undefined") return undefined;
  if (kind === "bigint") return redactString(String(value));
  if (kind === "function") return "[function]";
  if (kind === "symbol") return "[symbol]";
  if (kind !== "object") return "[unknown]";
  const object = value as object;
  if (seen.has(object)) return "[circular]";
  seen.add(object);
  try {
    if (Array.isArray(object)) {
      const lengthProp = readOwn(object, "length");
      const rawLength = lengthProp.ok && typeof lengthProp.value === "number" && Number.isFinite(lengthProp.value) ? Math.max(0, Math.floor(lengthProp.value)) : 0;
      const length = Math.min(rawLength, MAX_ARRAY);
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        const prop = readOwn(object, String(i));
        if (!prop.ok) {
          out.push("[unreadable]");
          continue;
        }
        const next = scrub(prop.value, depth + 1, seen);
        out.push(next === undefined ? null : next);
      }
      if (rawLength > MAX_ARRAY) out.push("[truncated]");
      return out;
    }
    if (object instanceof Date) {
      try {
        const time = object.getTime();
        return Number.isFinite(time) ? object.toISOString() : "[invalid date]";
      } catch {
        return "[date]";
      }
    }
    if (object instanceof Error) {
      const name = readOwn(object, "name");
      const message = readOwn(object, "message");
      const text = `${name.ok && typeof name.value === "string" ? name.value : "Error"}: ${message.ok && typeof message.value === "string" ? message.value : ""}`;
      return redactString(text);
    }
    let prototype: object | null;
    try {
      prototype = Object.getPrototypeOf(object);
    } catch {
      return "[unreadable]";
    }
    if (prototype !== Object.prototype && prototype !== null) return "[non-plain]";
    let keys: string[];
    try {
      keys = Object.keys(object);
    } catch {
      return "[unreadable]";
    }
    const out: Record<string, unknown> = {};
    for (const key of keys.slice(0, MAX_KEYS)) {
      if (SENSITIVE_KEY.test(key)) continue;
      const prop = readOwn(object, key);
      if (!prop.ok) continue;
      const next = scrub(prop.value, depth + 1, seen);
      if (next === undefined) continue;
      // defineProperty avoids the __proto__ setter and keeps prototype pollution out of the log.
      Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return "[unreadable]";
  } finally {
    seen.delete(object);
  }
}

function sanitizeLoadedEntry(raw: unknown): AuditEntry {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("entry is not an object");
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(raw);
  } catch {
    throw new Error("entry prototype is unreadable");
  }
  if (prototype !== Object.prototype && prototype !== null) throw new Error("entry is not a plain object");
  const field = (name: string): unknown => {
    const prop = readOwn(raw, name);
    if (!prop.ok) throw new Error(`entry field ${name} is unreadable`);
    return prop.value;
  };
  const id = field("id");
  const at = field("at");
  const action = field("action");
  const actor = field("actor");
  if (typeof id !== "string" || !id) throw new Error("entry id is missing");
  if (typeof at !== "string" || !at || Number.isNaN(Date.parse(at))) throw new Error("entry timestamp is invalid");
  if (typeof action !== "string" || !action) throw new Error("entry action is missing");
  if (typeof actor !== "string" || !actor) throw new Error("entry actor is missing");
  const rawIp = field("ip");
  if (rawIp !== undefined && typeof rawIp !== "string") throw new Error("entry ip is invalid");
  const rawDetail = field("detail");
  let detail: Record<string, unknown> | undefined;
  if (rawDetail !== undefined) {
    if (!rawDetail || typeof rawDetail !== "object" || Array.isArray(rawDetail)) throw new Error("entry detail is invalid");
    const scrubbed = scrub(rawDetail);
    if (!scrubbed || typeof scrubbed !== "object" || Array.isArray(scrubbed)) throw new Error("entry detail is unreadable");
    detail = scrubbed as Record<string, unknown>;
  }
  return {
    id: clip(id, 200),
    at,
    action: clip(action, 200),
    actor: clip(actor, 100),
    ...(typeof rawIp === "string" && rawIp ? { ip: clip(rawIp, 100) } : {}),
    ...(detail ? { detail } : {}),
  };
}

function cloneEntry(entry: AuditEntry): AuditEntry {
  return structuredClone(entry);
}

/** Records an audit entry through any implementation without letting an audit failure break the caller. */
export function recordAudit(target: { record(input: AuditRecordInput): void } | undefined, input: AuditRecordInput): void {
  if (!target) return;
  try {
    target.record(input);
  } catch (error) {
    try {
      console.error(`[audit] record failed: ${safeErrorText(error)}`);
    } catch {
      // Last-resort reporting failed; callers must still succeed.
    }
  }
}

/** The actor label for an HTTP request, only when that credential actually authenticated it. */
export function actorOf(
  request: { headers: Record<string, unknown> },
  auth?: { actorOf(headers: Record<string, string | string[] | undefined>): string },
): string {
  if (!auth) return "session";
  return auth.actorOf(request.headers as Record<string, string | string[] | undefined>);
}

export class AuditLog {
  private entries: AuditEntry[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();
  /** Bumped on every local change so unchanged/empty flushes do not write and failed writes can retry. */
  private revision = 0;
  private savedRevision = 0;
  /** Fail closed after an unreadable/corrupt initial load so pending records cannot overwrite stored history. */
  private loadFailed = false;

  constructor(
    private readonly storage: Storage,
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

  private warnSafe(msg: string, extra?: object): void {
    try {
      this.warn?.(msg, extra);
    } catch (error) {
      try {
        console.error(`[audit] ${msg}`, extra, `(warning handler failed: ${safeErrorText(error)})`);
      } catch {
        // Last-resort reporting failed; audit must never take the request down.
      }
    }
  }

  private parseStored(raw: unknown): { ok: true; entries: AuditEntry[] } | { ok: false } {
    if (raw === undefined || raw === null) return { ok: true, entries: [] };
    if (!Array.isArray(raw)) {
      this.warnSafe("audit log ignored: stored value is not an array", { type: typeof raw });
      return { ok: false };
    }
    const valid: AuditEntry[] = [];
    let invalid = 0;
    for (const item of raw) {
      try {
        valid.push(sanitizeLoadedEntry(item));
      } catch {
        invalid += 1;
      }
    }
    if (invalid > 0) {
      this.warnSafe("audit log could not be loaded: invalid stored record", { dropped: invalid });
      return { ok: false };
    }
    if (valid.length > AUDIT_LIMIT) {
      const dropped = valid.length - AUDIT_LIMIT;
      this.warnSafe("audit log trimmed to the newest entries", { dropped, kept: AUDIT_LIMIT });
      return { ok: true, entries: valid.slice(-AUDIT_LIMIT) };
    }
    return { ok: true, entries: valid };
  }

  async load(): Promise<void> {
    this.revision = 0;
    this.savedRevision = 0;
    let raw: unknown;
    try {
      raw = await this.storage.get<unknown>(AUDIT_KEY);
    } catch (error) {
      this.loadFailed = true;
      this.warnSafe("audit log could not be loaded; starting empty", { error: safeErrorText(error) });
      this.entries = [];
      return;
    }
    let parsed: { ok: true; entries: AuditEntry[] } | { ok: false };
    try {
      parsed = this.parseStored(raw);
    } catch (error) {
      this.loadFailed = true;
      this.warnSafe("audit log could not be loaded; starting empty", { error: safeErrorText(error) });
      this.entries = [];
      return;
    }
    if (!parsed.ok) {
      this.loadFailed = true;
      this.entries = [];
      return;
    }
    this.loadFailed = false;
    this.entries = parsed.entries;
  }

  list(limit = 200): AuditEntry[] {
    const requested = Number.isFinite(limit) ? Math.floor(limit) : 200;
    const n = Math.max(1, Math.min(requested, AUDIT_LIMIT));
    return this.entries.slice(-n).reverse().map(cloneEntry);
  }

  record(input: AuditRecordInput): void {
    try {
      const actionRaw = readOwn(input, "action");
      const actorRaw = readOwn(input, "actor");
      const ipRaw = readOwn(input, "ip");
      const detailRaw = readOwn(input, "detail");
      if (!actionRaw.ok || typeof actionRaw.value !== "string" || !actionRaw.value) return;
      const action = clip(actionRaw.value, 200);
      const actor = actorRaw.ok && typeof actorRaw.value === "string" && actorRaw.value ? clip(actorRaw.value, 100) : "unknown";
      const ip = ipRaw.ok && typeof ipRaw.value === "string" && ipRaw.value ? clip(ipRaw.value, 100) : undefined;
      let detail: Record<string, unknown> | undefined;
      if (detailRaw.ok && detailRaw.value !== undefined && detailRaw.value !== null) {
        if (typeof detailRaw.value !== "object" || Array.isArray(detailRaw.value)) {
          this.warnSafe("audit log detail ignored: not an object", { action });
        } else {
          try {
            const scrubbed = scrub(detailRaw.value);
            if (scrubbed && typeof scrubbed === "object" && !Array.isArray(scrubbed)) detail = scrubbed as Record<string, unknown>;
          } catch (error) {
            this.warnSafe("audit log detail ignored: unreadable", { action, error: safeErrorText(error) });
          }
        }
      }
      const entry: AuditEntry = {
        id: `a_${randomUUID()}`,
        at: new Date().toISOString(),
        action,
        actor,
        ...(ip ? { ip } : {}),
        ...(detail ? { detail } : {}),
      };
      this.entries.push(entry);
      if (this.entries.length > AUDIT_LIMIT) this.entries.splice(0, this.entries.length - AUDIT_LIMIT);
      this.revision += 1;
      try {
        this.scheduleSave();
      } catch (error) {
        this.warnSafe("audit log save could not be scheduled", { error: safeErrorText(error) });
      }
    } catch (error) {
      // Getters/proxies on the input or an unexpected runtime failure must never break the caller.
      this.warnSafe("audit log record failed", { error: safeErrorText(error) });
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    const timer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 300);
    this.saveTimer = timer;
    timer.unref?.();
  }

  private clearSaveTimer(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  /** Retries the initial read before the first save; never overwrites stored data that was not loaded. */
  private async tryLoadForSave(): Promise<boolean> {
    let raw: unknown;
    try {
      raw = await this.storage.get<unknown>(AUDIT_KEY);
    } catch (error) {
      this.warnSafe("audit log could not be loaded; preserving stored audit data", { error: safeErrorText(error) });
      return false;
    }
    let parsed: { ok: true; entries: AuditEntry[] } | { ok: false };
    try {
      parsed = this.parseStored(raw);
    } catch (error) {
      this.warnSafe("audit log save skipped: stored audit data could not be read", { error: safeErrorText(error) });
      return false;
    }
    if (!parsed.ok) return false;
    this.loadFailed = false;
    const merged = [...parsed.entries, ...this.entries];
    this.entries = merged.length > AUDIT_LIMIT ? merged.slice(-AUDIT_LIMIT) : merged;
    return true;
  }

  private beginSave(): Promise<{ ok: true } | { ok: false; error: unknown }> {
    if (this.revision === this.savedRevision) return this.saving.then(() => ({ ok: true as const }));
    const run = this.saving.then(async (): Promise<{ ok: true } | { ok: false; error: unknown }> => {
      if (this.revision === this.savedRevision) return { ok: true as const };
      if (this.loadFailed) {
        const loaded = await this.tryLoadForSave();
        if (!loaded) {
          const error = new Error("stored audit data could not be loaded; refusing to overwrite");
          this.warnSafe("audit log save skipped: stored audit data has not been loaded", {});
          return { ok: false as const, error };
        }
      }
      const revision = this.revision;
      let snapshot: AuditEntry[];
      try {
        snapshot = this.entries.map(cloneEntry);
      } catch (error) {
        this.warnSafe("audit log save failed", { error: safeErrorText(error) });
        return { ok: false as const, error };
      }
      try {
        await this.storage.set(AUDIT_KEY, snapshot);
        if (revision > this.savedRevision) this.savedRevision = revision;
        return { ok: true as const };
      } catch (error) {
        // Keep savedRevision unchanged so a later record/flush retries the snapshot.
        this.warnSafe("audit log save failed", { error: safeErrorText(error) });
        return { ok: false as const, error };
      }
    });
    this.saving = run.then(
      () => undefined,
      (error) => {
        this.warnSafe("audit log save failed", { error: safeErrorText(error) });
      },
    );
    return run;
  }

  private save(): Promise<void> {
    if (this.revision === this.savedRevision) return this.saving;
    void this.beginSave().then(
      () => undefined,
      (error) => {
        this.warnSafe("audit log save failed", { error: safeErrorText(error) });
      },
    );
    return this.saving;
  }

  /**
   * Strict shutdown flush: loops (bounded) until the latest revision is persisted, including records
   * added while an earlier save was in flight, and throws if persistence fails. Runtime record() and
   * the default non-strict flush remain non-throwing.
   */
  async flushStrict(maxAttempts = 3): Promise<void> {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new RangeError("maxAttempts must be a positive integer");
    this.clearSaveTimer();
    let lastError: unknown = new Error("pending audit entries were not persisted");
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.revision === this.savedRevision) {
        this.clearSaveTimer();
        return;
      }
      const result = await this.beginSave();
      if (!result.ok) {
        lastError = result.error;
      } else if (this.revision !== this.savedRevision) {
        lastError = new Error("audit entries changed while saving; retrying latest snapshot");
      }
    }
    if (this.revision === this.savedRevision) {
      this.clearSaveTimer();
      return;
    }
    throw new Error(`audit log flush failed after ${maxAttempts} attempt(s): ${safeErrorText(lastError)}`, {
      cause: lastError instanceof Error ? lastError : undefined,
    });
  }

  /**
   * Writes pending entries now (used by tests and non-critical paths). By default save failures warn
   * and resolve; pass `{ strict: true }` for shutdown to retry the latest revision and surface failure.
   */
  async flush(options: { strict?: boolean; maxAttempts?: number } = {}): Promise<void> {
    if (options.strict) return this.flushStrict(options.maxAttempts);
    this.clearSaveTimer();
    await this.save();
  }
}
