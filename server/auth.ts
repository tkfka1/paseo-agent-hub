import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Storage } from "./storage.js";

export const SESSION_COOKIE = "agent_hub_session";

/**
 * Token login. The browser trades the access token for a signed, expiring session cookie,
 * so the token itself is never stored client-side. Changing the token invalidates every session.
 */
export class TokenAuth {
  private constructor(
    private readonly token: string,
    private readonly key: Buffer,
    private readonly sessionMs: number,
  ) {}

  /** Uses `HUB_TOKEN`, or reads/creates a stored token (the `token` file, or the database). */
  static async create(options: { token: string | null; dataDir: string; sessionDays: number; storage: Storage }): Promise<{
    auth: TokenAuth;
    generated: string | null;
    file: string | null;
  }> {
    let token = options.token;
    let generated: string | null = null;
    let file: string | null = null;
    if (!token && options.storage.kind === "file") {
      file = path.join(options.dataDir, "token");
      await fs.mkdir(options.dataDir, { recursive: true, mode: 0o700 });
      try {
        token = (await fs.readFile(file, "utf8")).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (!token) {
        token = randomBytes(24).toString("base64url");
        await fs.writeFile(file, `${token}\n`, { mode: 0o600 });
        generated = token;
      }
    } else if (!token) {
      file = `${options.storage.kind} (agent_hub_kv.token)`;
      token = (await options.storage.get<string>("token")) ?? null;
      if (!token) {
        token = randomBytes(24).toString("base64url");
        await options.storage.set("token", token);
        generated = token;
      }
    }
    if (!token || token.length < 16) throw new Error("HUB_TOKEN must be at least 16 characters");
    const key = createHmac("sha256", "agent-hub-session").update(token).digest();
    return { auth: new TokenAuth(token, key, Math.max(1, options.sessionDays) * 86_400_000), generated, file };
  }

  checkToken(candidate: unknown): boolean {
    if (typeof candidate !== "string") return false;
    const a = createHmac("sha256", this.key).update(candidate.trim()).digest();
    const b = createHmac("sha256", this.key).update(this.token).digest();
    return timingSafeEqual(a, b);
  }

  issueSession(): { value: string; maxAgeSeconds: number } {
    const expires = Date.now() + this.sessionMs;
    const body = `v1.${expires}.${randomBytes(9).toString("base64url")}`;
    return { value: `${body}.${this.sign(body)}`, maxAgeSeconds: Math.floor(this.sessionMs / 1000) };
  }

  checkSession(value: string | undefined): boolean {
    if (!value) return false;
    const index = value.lastIndexOf(".");
    if (index < 0) return false;
    const body = value.slice(0, index);
    const sig = Buffer.from(value.slice(index + 1));
    const expected = Buffer.from(this.sign(body));
    if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return false;
    const [version, expires] = body.split(".");
    return version === "v1" && Number(expires) > Date.now();
  }

  /** Accepts a session cookie or `Authorization: Bearer <token>` (for scripts). */
  isAuthorized(headers: Record<string, string | string[] | undefined>): boolean {
    const auth = headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ") && this.checkToken(auth.slice(7))) return true;
    return this.checkSession(readCookie(headers.cookie, SESSION_COOKIE));
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }
}

export function readCookie(header: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

/** Fixed-window limiter for login attempts, per client address. */
export class AttemptLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit;
  }
}
