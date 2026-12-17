import { randomUUID } from "node:crypto";
import type { Storage } from "./storage.js";

/**
 * Persistent audit trail for sensitive changes: login, account/passkeys, host changes,
 * auto-approve rules and approvals, backup restore, and tool installs.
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

export const AUDIT_KEY = "auditLog";
export const AUDIT_LIMIT = 1000;
const SENSITIVE = /token|password|passwd|secret|authorization|cookie|connection/i;

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[depth]";
  if (typeof value === "string") return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE.test(k)) continue;
      out[k] = scrub(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** The actor label for an HTTP request (Bearer token vs signed-in browser session). */
export function actorOf(request: { headers: Record<string, unknown> }): string {
  const auth = request.headers.authorization;
  return typeof auth === "string" && auth.startsWith("Bearer ") ? "token" : "session";
}

export class AuditLog {
  private entries: AuditEntry[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly storage: Storage,
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

  async load(): Promise<void> {
    this.entries = (await this.storage.get<AuditEntry[]>(AUDIT_KEY)) ?? [];
  }

  list(limit = 200): AuditEntry[] {
    const n = Math.max(1, Math.min(limit, AUDIT_LIMIT));
    return this.entries.slice(-n).reverse();
  }

  record(input: { action: string; actor?: string; ip?: string; detail?: Record<string, unknown> }): void {
    const entry: AuditEntry = {
      id: `a_${randomUUID().slice(0, 8)}`,
      at: new Date().toISOString(),
      action: input.action,
      actor: input.actor ?? "unknown",
      ...(input.ip ? { ip: input.ip } : {}),
      ...(input.detail ? { detail: scrub(input.detail) as Record<string, unknown> } : {}),
    };
    this.entries.push(entry);
    if (this.entries.length > AUDIT_LIMIT) this.entries = this.entries.slice(-AUDIT_LIMIT);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save();
    }, 300);
    this.saveTimer.unref?.();
  }

  private save(): Promise<void> {
    const snapshot = [...this.entries];
    this.saving = this.saving
      .then(() => this.storage.set(AUDIT_KEY, snapshot))
      .catch((error) => this.warn?.("audit log save failed", { error: error instanceof Error ? error.message : String(error) }));
    return this.saving;
  }

  /** Writes pending entries now (used on shutdown and in tests). */
  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    await this.save();
  }
}
