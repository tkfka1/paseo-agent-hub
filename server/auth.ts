import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Storage } from "./storage.js";

export const SESSION_COOKIE = "agent_hub_session";

/** The login account: a user name and a scrypt hash of the password. Stored under `account`. */
export interface Account {
  username: string;
  salt: string;
  hash: string;
  /** Bumped on every password change; sessions issued before it stop working. */
  epoch: number;
  updatedAt: string;
}

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
function hashPassword(password: string, salt: string): Promise<string> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? reject(err) : resolve(key.toString("base64url")))),
  );
}

/** Rules for a new user name and password (said in Korean, as the form shows them). */
export function accountProblem(username: string, password: string): string | null {
  if (!/^[A-Za-z0-9._@-]{3,40}$/.test(username)) return "아이디는 영문, 숫자, . _ @ - 로 3~40자입니다.";
  if (password.length < 8) return "비밀번호는 8자 이상입니다.";
  if (password.length > 200) return "비밀번호가 너무 깁니다.";
  if (password.toLowerCase().includes(username.toLowerCase())) return "비밀번호에 아이디를 넣지 마세요.";
  return null;
}

/**
 * Token login. The browser trades the access token for a signed, expiring session cookie,
 * so the token itself is never stored client-side. Changing the token invalidates every session.
 */
/** A signed-in browser, for 설정 → 계정 → 로그인한 기기. Keyed by the random part of its cookie. */
interface DeviceSession {
  id: string;
  device: string;
  ip: string;
  createdAt: string;
  lastSeenAt: string;
  expires: number;
  epoch: string;
  revoked?: boolean;
}

/** "iPhone · Safari" from a User-Agent; rough, only for telling devices apart. */
export function deviceName(ua: string | undefined): string {
  const u = ua ?? "";
  const os = /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? "Android" : /Mac OS X/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : /Linux/.test(u) ? "Linux" : "";
  const browser = /Edg\//.test(u) ? "Edge" : /SamsungBrowser/.test(u) ? "삼성 인터넷" : /CriOS|Chrome\//.test(u) ? "Chrome" : /FxiOS|Firefox\//.test(u) ? "Firefox" : /Safari\//.test(u) ? "Safari" : /AppleWebKit/.test(u) ? "앱" : "";
  return [os, browser].filter(Boolean).join(" · ") || (u ? u.slice(0, 40) : "알 수 없음");
}

export class TokenAuth {
  private account: Account | null = null;
  private devices = new Map<string, DeviceSession>();
  private saveTimer: NodeJS.Timeout | null = null;
  private pendingDeviceWrite: Promise<void> | null = null;
  private storage: Storage | null = null;
  /** Bumped by "다른 기기 모두 로그아웃" (and with the account): sessions carry it. */
  private sessionEpoch = 0;
  private constructor(
    private readonly token: string,
    private readonly key: Buffer,
    private readonly sessionMs: number,
  ) {}

  /** Loads the login account, if one was set. */
  async loadAccount(storage: Storage): Promise<void> {
    this.storage = storage;
    this.account = (await storage.get<Account>("account")) ?? null;
    this.sessionEpoch = (await storage.get<number>("sessionEpoch")) ?? 0;
    this.devices = new Map(((await storage.get<DeviceSession[]>("sessions")) ?? []).map((d) => [d.id, d]));
  }

  /** The random id inside a v2 cookie (the signature is checked by checkSession, not here). */
  private idOf(value: string | undefined): string | null {
    const parts = value?.split(".");
    return parts?.[0] === "v2" && parts.length === 5 ? parts[3] : null;
  }

  private persistDevices(): Promise<void> {
    if (!this.storage) return Promise.resolve();
    const now = Date.now();
    const epoch = this.epoch();
    for (const [id, d] of this.devices) if (d.expires <= now || d.epoch !== epoch) this.devices.delete(id);
    return this.storage.set("sessions", [...this.devices.values()].slice(-200));
  }

  /** Writes the device list a few seconds after it changes (lastSeenAt moves often). */
  private saveDevices(): void {
    if (!this.storage || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      const write = this.persistDevices();
      this.pendingDeviceWrite = write;
      void write
        .catch((error) => {
          try {
            console.error(`[auth] session save failed: ${error instanceof Error ? error.message : String(error)}`);
          } catch {
            // Last-resort reporting failed; auth requests must continue.
          }
        })
        .finally(() => {
          if (this.pendingDeviceWrite === write) this.pendingDeviceWrite = null;
        });
    }, 3000);
    this.saveTimer.unref?.();
  }

  /** Flushes a pending device-list debounce and waits for in-flight writes before storage closes. */
  async stop(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      await this.persistDevices();
    }
    if (this.pendingDeviceWrite) await this.pendingDeviceWrite;
  }

  /** Called on each signed-in request with a cookie: notes the device and when it was last here. */
  seen(value: string | undefined, ua: string | undefined, ip: string): void {
    const id = this.idOf(value);
    if (!id) return;
    const now = new Date();
    const d = this.devices.get(id);
    if (d) {
      const moved = now.getTime() - Date.parse(d.lastSeenAt) > 60_000 || d.ip !== ip;
      d.lastSeenAt = now.toISOString();
      d.ip = ip;
      if (moved) this.saveDevices();
      return;
    }
    // A cookie from before the list existed: count it from its issue time.
    const expires = Number(value!.split(".")[1]);
    this.devices.set(id, { id, device: deviceName(ua), ip, createdAt: new Date(expires - this.sessionMs).toISOString(), lastSeenAt: now.toISOString(), expires, epoch: this.epoch() });
    this.saveDevices();
  }

  /** 로그인한 기기, newest use first; `current` marks the caller's. */
  listDevices(current: string | undefined): Array<Omit<DeviceSession, "epoch" | "revoked" | "expires"> & { current: boolean }> {
    const now = Date.now();
    const epoch = this.epoch();
    const me = this.idOf(current);
    return [...this.devices.values()]
      .filter((d) => !d.revoked && d.expires > now && d.epoch === epoch)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map(({ id, device, ip, createdAt, lastSeenAt }) => ({ id, device, ip, createdAt, lastSeenAt, current: id === me }));
  }

  /** Signs one device out: its cookie stops working (kept as revoked until it would have expired). */
  async revokeDevice(id: string): Promise<boolean> {
    const d = this.devices.get(id);
    if (!d || d.revoked) return false;
    d.revoked = true;
    await this.storage?.set("sessions", [...this.devices.values()]);
    return true;
  }

  /** Logout: this cookie is done, even if someone kept a copy. Returns true only when a session was revoked. */
  async endSession(value: string | undefined): Promise<boolean> {
    const id = this.idOf(value);
    if (!id || !this.checkSession(value)) return false;
    const d = this.devices.get(id);
    if (d) {
      if (d.revoked) return false;
      d.revoked = true;
    } else {
      this.devices.set(id, { id, device: "", ip: "", createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), expires: Number(value!.split(".")[1]), epoch: this.epoch(), revoked: true });
    }
    await this.storage?.set("sessions", [...this.devices.values()]);
    return true;
  }

  hasAccount(): boolean {
    return this.account !== null;
  }

  accountName(): string | null {
    return this.account?.username ?? null;
  }

  /** User name and password, compared in constant time; a wrong user name costs the same as a wrong password. */
  async checkPassword(username: unknown, password: unknown): Promise<boolean> {
    if (typeof username !== "string" || typeof password !== "string" || !this.account) return false;
    const hash = Buffer.from(await hashPassword(password, this.account.salt));
    const want = Buffer.from(this.account.hash);
    const sameName = timingSafeEqual(createHmac("sha256", this.key).update(username.trim().toLowerCase()).digest(), createHmac("sha256", this.key).update(this.account.username.toLowerCase()).digest());
    return hash.length === want.length && timingSafeEqual(hash, want) && sameName;
  }

  /** Sessions are valid for this account version and this sign-out round. */
  private epoch(): string {
    return `${this.account?.epoch ?? 0}-${this.sessionEpoch}`;
  }

  /** 다른 기기 모두 로그아웃: every session stops working; the caller gets a new one. */
  async signOutEverywhere(): Promise<void> {
    if (!this.storage) throw new Error("account storage not loaded");
    this.sessionEpoch += 1;
    await this.storage.set("sessionEpoch", this.sessionEpoch);
  }

  /** Sets or changes the account; sessions issued before stop working. Returns the new epoch. */
  async setAccount(username: string, password: string): Promise<number> {
    if (!this.storage) throw new Error("account storage not loaded");
    const salt = randomBytes(16).toString("base64url");
    const next: Account = { username: username.trim(), salt, hash: await hashPassword(password, salt), epoch: (this.account?.epoch ?? 0) + 1, updatedAt: new Date().toISOString() };
    await this.storage.set("account", next);
    this.account = next;
    return next.epoch;
  }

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

  issueSession(meta?: { ua?: string; ip?: string }): { value: string; maxAgeSeconds: number } {
    const expires = Date.now() + this.sessionMs;
    const id = randomBytes(9).toString("base64url");
    const body = `v2.${expires}.${this.epoch()}.${id}`;
    if (meta) {
      const now = new Date().toISOString();
      this.devices.set(id, { id, device: deviceName(meta.ua), ip: meta.ip ?? "", createdAt: now, lastSeenAt: now, expires, epoch: this.epoch() });
      this.saveDevices();
    }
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
    const [version, expires, epoch] = body.split(".");
    if (!(Number(expires) > Date.now())) return false;
    // v1 sessions (before accounts) stay valid until an account is set; after that only this epoch's.
    if (version === "v1") return !this.account && this.sessionEpoch === 0;
    return version === "v2" && epoch === this.epoch() && !this.devices.get(body.split(".")[3])?.revoked;
  }

  /** Case-insensitive header lookup, including duplicate headers supplied as an array. */
  private headerOf(headers: Record<string, unknown>, name: string): unknown {
    if (Object.prototype.hasOwnProperty.call(headers, name)) return readHeader(headers, name);
    const lower = name.toLowerCase();
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return readHeader(headers, key);
    }
    return undefined;
  }

  /**
   * The Bearer token from Authorization, accepting case-insensitive schemes and header arrays.
   * Conflicting duplicate Bearer credentials are rejected rather than picking one.
   */
  private bearerTokenOf(headers: Record<string, unknown>): string | null {
    const raw = this.headerOf(headers, "authorization");
    const values = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
    const tokens: string[] = [];
    for (const value of values) {
      if (typeof value !== "string") continue;
      const match = /^Bearer[ \t]+(.+)$/i.exec(value.trim());
      if (!match) continue;
      const token = match[1].trim();
      if (token) tokens.push(token);
    }
    if (!tokens.length) return null;
    if (tokens.some((token) => token !== tokens[0])) return null;
    return tokens[0];
  }

  /** The session cookie in these headers, when it is valid. */
  sessionOf(headers: Record<string, string | string[] | undefined>): string | undefined {
    const value = this.sessionCookieValue(headers);
    return this.checkSession(value) ? value : undefined;
  }

  /** Accepts a session cookie or `Authorization: Bearer <token>` (for scripts). */
  isAuthorized(headers: Record<string, string | string[] | undefined>): boolean {
    const bearer = this.bearerTokenOf(headers as Record<string, unknown>);
    if (bearer !== null && this.checkToken(bearer)) return true;
    return this.checkSession(this.sessionCookieValue(headers));
  }

  private sessionCookieValue(headers: Record<string, unknown>): string | undefined {
    const cookie = this.headerOf(headers, "cookie");
    return readCookie(Array.isArray(cookie) ? cookie.filter((v): v is string => typeof v === "string") : typeof cookie === "string" ? cookie : undefined, SESSION_COOKIE);
  }

  /** The actor derived from the credential that actually authenticated the request. */
  actorOf(headers: Record<string, string | string[] | undefined>): "token" | "session" {
    const bearer = this.bearerTokenOf(headers as Record<string, unknown>);
    return bearer !== null && this.checkToken(bearer) ? "token" : "session";
  }

  private sign(body: string): string {
    return createHmac("sha256", this.key).update(body).digest("base64url");
  }
}

function readHeader(headers: Record<string, unknown>, key: string): unknown {
  try {
    return headers[key];
  } catch {
    return undefined;
  }
}

export function readCookie(header: string | string[] | undefined, name: string): string | undefined {
  const raw = Array.isArray(header) ? header.join("; ") : header;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      const value = rest.join("=");
      try {
        return decodeURIComponent(value);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
        return value;
      }
    }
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
