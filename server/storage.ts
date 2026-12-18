import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Where the hub keeps its small state (saved hosts, groups, generated token).
 * Each key holds one JSON document. Backends: files (default), SQLite, MySQL/MariaDB,
 * PostgreSQL (and CockroachDB), SQL Server, Oracle, MongoDB and Redis.
 */
export interface Storage {
  readonly kind: string;
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  /** Removes a key so a later get returns undefined. Used by backup rollback and storage tools. */
  delete(key: string): Promise<void>;
  close(): Promise<void>;
}

/** True when a write changed storage before failing (for example after rename, during directory sync). */
export function isCommittedWriteError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { committed?: unknown }).committed === true);
}

export type WriteWarning = (msg: string, extra?: object) => void;

/**
 * Runs one storage mutation. A committed write error (the value changed, then a durability sync
 * failed) is reported as a warning and treated as success, so callers keep memory and live state
 * in sync with what was actually saved. Any other error propagates unchanged.
 */
export async function commitStorageWrite(description: string, write: () => Promise<void>, warn?: WriteWarning): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (!isCommittedWriteError(error)) throw error;
    const message = `${description} was committed but directory sync failed`;
    const extra = { error: error instanceof Error ? error.message : String(error) };
    if (warn) warn(message, extra);
    else console.warn(message, extra);
  }
}

/** AES-256-GCM for stored documents, so daemon passwords are not readable in the database. */
export class Sealer {
  private readonly key: Buffer | null;
  constructor(secret: string | null) {
    this.key = secret ? createHash("sha256").update(secret).digest() : null;
  }
  seal(text: string): string {
    if (!this.key) return text;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return `enc:v1:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}`;
  }
  open(stored: string): string {
    if (!stored.startsWith("enc:v1:")) return stored;
    if (!this.key) throw new Error("Stored data is encrypted; set HUB_ENCRYPTION_KEY");
    const raw = Buffer.from(stored.slice(7), "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }
}

const TEMP_FILE = /\.json\.\d+\.[0-9a-f]+\.tmp$|\.json\.\d+\.tmp$/;
const STALE_TEMP_MS = 60 * 60 * 1000;

/** Durably flush a directory entry after rename/unlink where the platform and filesystem support it. */
export async function syncDirectory(dir: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(dir, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EINVAL" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EISDIR" || code === "EPERM" || code === "ENOSYS") return;
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP" && code !== "EISDIR" && code !== "EPERM" && code !== "ENOSYS") throw error;
  } finally {
    await handle.close();
  }
}

class FileStorage implements Storage {
  readonly kind = "file";
  /** Writes/deletes to one key run in call order; different keys can proceed in parallel. */
  private readonly writes = new Map<string, Promise<void>>();
  private closed = false;
  constructor(
    private readonly dir: string,
    private readonly sealer: Sealer,
  ) {}
  private ensureOpen(): void {
    if (this.closed) throw new Error("File storage is closed");
  }
  private file(key: string) {
    return path.join(this.dir, `${key}.json`);
  }
  async init(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    // mkdir does not tighten permissions of an existing directory.
    await fs.chmod(this.dir, 0o700);
    const now = Date.now();
    for (const name of await fs.readdir(this.dir)) {
      if (!TEMP_FILE.test(name)) continue;
      const full = path.join(this.dir, name);
      try {
        const info = await fs.stat(full);
        if (!info.isFile() || now - info.mtimeMs < STALE_TEMP_MS) continue;
        await fs.rm(full, { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  private enqueue(key: string, task: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(task);
    this.writes.set(key, run);
    return run.finally(() => {
      if (this.writes.get(key) === run) this.writes.delete(key);
    });
  }
  private async writeFile(file: string, body: string): Promise<void> {
    // A unique temp name per write: concurrent saves must not share a temp file or replace one another.
    const tmp = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    let created = false;
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      handle = await fs.open(tmp, "wx", 0o600);
      created = true;
      await handle.writeFile(body, "utf8");
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(tmp, file);
      created = false;
      try {
        await syncDirectory(this.dir);
      } catch (error) {
        // The rename already committed the new value; surface the durability failure without
        // pretending the write was rolled back (callers must not restore an older in-memory value).
        throw Object.assign(new Error(`FileStorage.set committed "${file}" but directory sync failed: ${(error as Error).message}`), {
          cause: error,
          committed: true,
        });
      }
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      if (handle) await handle.close().catch((closeError) => cleanupErrors.push(closeError));
      if (created) await fs.rm(tmp, { force: true }).catch((removeError) => cleanupErrors.push(removeError));
      if (cleanupErrors.length) throw new AggregateError([error, ...cleanupErrors], `FileStorage.set failed and temp cleanup also failed: ${(error as Error).message}`);
      throw error;
    }
  }
  async get<T>(key: string): Promise<T | undefined> {
    this.ensureOpen();
    try {
      return JSON.parse(this.sealer.open((await fs.readFile(this.file(key), "utf8")).trim())) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  async set(key: string, value: unknown): Promise<void> {
    this.ensureOpen();
    // Snapshot and serialize synchronously before any await so callers can reuse/mutate objects.
    const file = this.file(key);
    const body = `${this.sealer.seal(JSON.stringify(value, null, 2))}\n`;
    await this.enqueue(key, () => this.writeFile(file, body));
  }
  async delete(key: string): Promise<void> {
    this.ensureOpen();
    await this.enqueue(key, async () => {
      const file = this.file(key);
      await fs.rm(file, { force: true });
      try {
        await syncDirectory(this.dir);
      } catch (error) {
        // The unlink already committed the deletion; report the durability failure as committed.
        throw Object.assign(new Error(`FileStorage.delete committed "${file}" but directory sync failed: ${(error as Error).message}`), {
          cause: error,
          committed: true,
        });
      }
    });
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.writes.values()]);
  }
}

const TABLE = "agent_hub_kv";

/** SQLite through Node's built-in driver (no extra package). One file, good for a single hub. */
class SqliteStorage implements Storage {
  readonly kind = "sqlite";
  private constructor(
    private readonly db: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer): Promise<SqliteStorage> {
    const { DatabaseSync } = await import("node:sqlite");
    const file = sqlitePath(url);
    if (file !== ":memory:") await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`);
    if (file !== ":memory:") await fs.chmod(file, 0o600).catch(() => undefined);
    return new SqliteStorage(db, sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const row = this.db.prepare(`SELECT v FROM ${TABLE} WHERE k = ?`).get(key);
    return row ? (JSON.parse(this.sealer.open(String(row.v))) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    this.db
      .prepare(`INSERT INTO ${TABLE} (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .run(key, this.sealer.seal(JSON.stringify(value)));
  }
  async delete(key: string): Promise<void> {
    this.db.prepare(`DELETE FROM ${TABLE} WHERE k = ?`).run(key);
  }
  async close(): Promise<void> {
    this.db.close();
  }
}

/** `sqlite:///abs/path.db`, `sqlite:relative.db`, `sqlite::memory:` → a file path. */
export function sqlitePath(url: string): string {
  const rest = url.replace(/^sqlite3?:/i, "");
  if (rest === ":memory:" || rest === "//:memory:") return ":memory:";
  if (rest.startsWith("///")) return decodeURIComponent(rest.slice(2));
  if (rest.startsWith("//")) return decodeURIComponent(rest.slice(2));
  return decodeURIComponent(rest);
}

class MySqlStorage implements Storage {
  readonly kind = "mysql";
  private constructor(
    private readonly pool: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer): Promise<MySqlStorage> {
    const mysql = await import("mysql2/promise");
    const parsed = new URL(url);
    const ssl = parsed.searchParams.get("ssl");
    parsed.searchParams.delete("ssl");
    const pool = mysql.createPool({
      uri: parsed.toString(),
      connectionLimit: 3,
      ...(ssl && ssl !== "false" ? { ssl: ssl === "insecure" ? { rejectUnauthorized: false } : {} } : {}),
    });
    await pool.query(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (k VARCHAR(64) PRIMARY KEY, v LONGTEXT NOT NULL, updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)`,
    );
    return new MySqlStorage(pool, sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const [rows] = await this.pool.query(`SELECT v FROM ${TABLE} WHERE k = ?`, [key]);
    return rows.length ? (JSON.parse(this.sealer.open(rows[0].v)) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.pool.query(`INSERT INTO ${TABLE} (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [
      key,
      this.sealer.seal(JSON.stringify(value)),
    ]);
  }
  async delete(key: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${TABLE} WHERE k = ?`, [key]);
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

class PostgresStorage implements Storage {
  readonly kind = "postgres";
  private constructor(
    private readonly pool: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer): Promise<PostgresStorage> {
    const pg = (await import("pg")).default;
    const pool = new pg.Pool({ connectionString: url, max: 3 });
    await pool.query(`CREATE TABLE IF NOT EXISTS ${TABLE} (k VARCHAR(64) PRIMARY KEY, v TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    return new PostgresStorage(pool, sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const { rows } = await this.pool.query(`SELECT v FROM ${TABLE} WHERE k = $1`, [key]);
    return rows.length ? (JSON.parse(this.sealer.open(rows[0].v)) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${TABLE} (k, v, updated_at) VALUES ($1, $2, now()) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = now()`,
      [key, this.sealer.seal(JSON.stringify(value))],
    );
  }
  async delete(key: string): Promise<void> {
    await this.pool.query(`DELETE FROM ${TABLE} WHERE k = $1`, [key]);
  }
  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** SQL Server and Azure SQL: `sqlserver://user:pass@host:1433/db?encrypt=true&trustServerCertificate=false`. */
class SqlServerStorage implements Storage {
  readonly kind = "sqlserver";
  private constructor(
    private readonly pool: any,
    private readonly sql: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer): Promise<SqlServerStorage> {
    const sql = (await import("mssql")).default;
    const u = new URL(url);
    const flag = (name: string, fallback: boolean) => {
      const v = u.searchParams.get(name);
      return v == null ? fallback : !/^(false|0|no)$/i.test(v);
    };
    const pool = await new sql.ConnectionPool({
      server: u.hostname,
      port: u.port ? Number(u.port) : 1433,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: decodeURIComponent(u.pathname.replace(/^\//, "")) || undefined,
      pool: { max: 3, min: 0 },
      options: { encrypt: flag("encrypt", true), trustServerCertificate: flag("trustServerCertificate", false) },
    }).connect();
    await pool
      .request()
      .query(`IF OBJECT_ID(N'${TABLE}', N'U') IS NULL CREATE TABLE ${TABLE} (k NVARCHAR(64) NOT NULL PRIMARY KEY, v NVARCHAR(MAX) NOT NULL, updated_at DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME())`);
    return new SqlServerStorage(pool, sql, sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const r = await this.pool.request().input("k", this.sql.NVarChar(64), key).query(`SELECT v FROM ${TABLE} WHERE k = @k`);
    return r.recordset.length ? (JSON.parse(this.sealer.open(r.recordset[0].v)) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.pool
      .request()
      .input("k", this.sql.NVarChar(64), key)
      .input("v", this.sql.NVarChar(this.sql.MAX), this.sealer.seal(JSON.stringify(value)))
      .query(
        `MERGE ${TABLE} WITH (HOLDLOCK) AS t USING (SELECT @k AS k) AS s ON t.k = s.k
         WHEN MATCHED THEN UPDATE SET v = @v, updated_at = SYSUTCDATETIME()
         WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
      );
  }
  async delete(key: string): Promise<void> {
    await this.pool.request().input("k", this.sql.NVarChar(64), key).query(`DELETE FROM ${TABLE} WHERE k = @k`);
  }
  async close(): Promise<void> {
    await this.pool.close();
  }
}

/** MongoDB (also DocumentDB / Cosmos DB for MongoDB): one document per key in `agent_hub_kv`. */
class MongoStorage implements Storage {
  readonly kind = "mongodb";
  private constructor(
    private readonly client: any,
    private readonly coll: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer): Promise<MongoStorage> {
    const { MongoClient } = await import("mongodb");
    const client = new MongoClient(url, { maxPoolSize: 3 });
    await client.connect();
    // The database comes from the URL path (`mongodb://host/mydb`); otherwise `agent_hub`.
    const name = new URL(url.replace(/^mongodb\+srv:/i, "mongodb:")).pathname.replace(/^\//, "") || "agent_hub";
    return new MongoStorage(client, client.db(decodeURIComponent(name)).collection(TABLE), sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const doc = await this.coll.findOne({ _id: key });
    return doc ? (JSON.parse(this.sealer.open(doc.v)) as T) : undefined;
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.coll.updateOne({ _id: key }, { $set: { v: this.sealer.seal(JSON.stringify(value)), updatedAt: new Date() } }, { upsert: true });
  }
  async delete(key: string): Promise<void> {
    await this.coll.deleteOne({ _id: key });
  }
  async close(): Promise<void> {
    await this.client.close();
  }
}

/** Redis, Valkey or KeyDB: keys `agent_hub_kv:<key>`. Use a persistent instance (AOF or RDB on). */
class RedisStorage implements Storage {
  readonly kind = "redis";
  private constructor(
    private readonly client: any,
    private readonly sealer: Sealer,
  ) {}
  static async open(url: string, sealer: Sealer, log: (msg: string, extra?: object) => void): Promise<RedisStorage> {
    const { createClient } = await import("redis");
    const client = createClient({ url });
    client.on("error", (error: Error) => log("redis error", { error: error.message }));
    await client.connect();
    return new RedisStorage(client, sealer);
  }
  async get<T>(key: string): Promise<T | undefined> {
    const v = await this.client.get(`${TABLE}:${key}`);
    return v == null ? undefined : (JSON.parse(this.sealer.open(v)) as T);
  }
  async set(key: string, value: unknown): Promise<void> {
    await this.client.set(`${TABLE}:${key}`, this.sealer.seal(JSON.stringify(value)));
  }
  async delete(key: string): Promise<void> {
    await this.client.del(`${TABLE}:${key}`);
  }
  async close(): Promise<void> {
    await this.client.quit();
  }
}

interface OracleOptions {
  user: string;
  password: string;
  connectString: string;
  walletDir?: string;
  walletPassword?: string;
  /** How often to touch the database. Always Free Autonomous Databases stop after 7 idle days. */
  keepAliveMs: number;
}

class OracleStorage implements Storage {
  readonly kind = "oracle";
  private timer: NodeJS.Timeout | null = null;
  lastKeepAlive: string | null = null;
  private constructor(
    private readonly pool: any,
    private readonly sealer: Sealer,
    /** The oracledb module, for bind types. */
    private readonly db: any,
  ) {}

  static async open(options: OracleOptions, sealer: Sealer, log: (msg: string, extra?: object) => void): Promise<OracleStorage> {
    const oracledb = (await import("oracledb")).default;
    oracledb.fetchAsString = [oracledb.CLOB];
    // The database may be starting up (or was stopped); keep trying instead of crashing the pod.
    let pool: any;
    for (let attempt = 1; ; attempt++) {
      try {
        pool = await oracledb.createPool({
          user: options.user,
          password: options.password,
          connectString: options.connectString,
          ...(options.walletDir ? { configDir: options.walletDir, walletLocation: options.walletDir } : {}),
          ...(options.walletPassword ? { walletPassword: options.walletPassword } : {}),
          poolMin: 0,
          poolMax: 3,
          poolTimeout: 300,
        });
        const conn = await pool.getConnection();
        await conn.close();
        break;
      } catch (error) {
        await pool?.close(0).catch(() => undefined);
        pool = undefined;
        const delay = Math.min(60_000, 2000 * attempt);
        log("oracle not reachable, retrying", { attempt, delayMs: delay, error: (error as Error).message.split("\n")[0] });
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    const storage = new OracleStorage(pool, sealer, oracledb);
    await storage.run(async (c) => {
      try {
        await c.execute(`CREATE TABLE ${TABLE} (k VARCHAR2(64) PRIMARY KEY, v CLOB NOT NULL, updated_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL)`);
      } catch (error) {
        if (!String((error as Error).message).includes("ORA-00955")) throw error; // already exists
      }
    });
    storage.startKeepAlive(options.keepAliveMs, log);
    return storage;
  }

  private async run<T>(fn: (conn: any) => Promise<T>): Promise<T> {
    const conn = await this.pool.getConnection();
    try {
      return await fn(conn);
    } finally {
      await conn.close();
    }
  }

  /** A real query plus a small write, so the database always sees activity. */
  private startKeepAlive(everyMs: number, log: (msg: string, extra?: object) => void): void {
    const beat = async () => {
      try {
        await this.set("keepalive", { at: new Date().toISOString() });
        this.lastKeepAlive = new Date().toISOString();
      } catch (error) {
        log("oracle keepalive failed", { error: (error as Error).message.split("\n")[0] });
      }
    };
    void beat();
    this.timer = setInterval(() => void beat(), everyMs);
    this.timer.unref();
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.run(async (c) => {
      const r = await c.execute(`SELECT v FROM ${TABLE} WHERE k = :k`, { k: key });
      return r.rows?.length ? (JSON.parse(this.sealer.open(String(r.rows[0][0]))) as T) : undefined;
    });
  }

  async set(key: string, value: unknown): Promise<void> {
    const v = this.sealer.seal(JSON.stringify(value));
    await this.run(async (c) => {
      await c.execute(
        `MERGE INTO ${TABLE} t USING (SELECT :k AS k FROM dual) s ON (t.k = s.k)
         WHEN MATCHED THEN UPDATE SET t.v = :v, t.updated_at = SYSTIMESTAMP
         WHEN NOT MATCHED THEN INSERT (k, v) VALUES (:k, :v)`,
        // Bound as a CLOB: a plain string bind fails past ~32 KB (ORA-03146), e.g. image thumbnails.
        { k: key, v: { val: v, type: this.db.CLOB } },
        { autoCommit: true },
      );
    });
  }

  async delete(key: string): Promise<void> {
    await this.run(async (c) => {
      await c.execute(`DELETE FROM ${TABLE} WHERE k = :k`, { k: key }, { autoCommit: true });
    });
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.pool.close(5);
  }
}

/** `oracle://user:pass@host:1521/service` (Easy Connect) or `oracle://user:pass@tns_alias?wallet=/dir&walletPassword=…`. */
export function oracleFromUrl(url: string): Omit<OracleOptions, "keepAliveMs"> {
  const u = new URL(url);
  const service = decodeURIComponent(u.pathname.replace(/^\//, ""));
  const wallet = u.searchParams.get("wallet") ?? undefined;
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    connectString: service ? `${u.hostname}${u.port ? `:${u.port}` : ""}/${service}` : u.hostname,
    ...(wallet ? { walletDir: wallet } : {}),
    ...(u.searchParams.get("walletPassword") ? { walletPassword: u.searchParams.get("walletPassword")! } : {}),
  };
}

export async function openStorage(options: {
  databaseUrl: string | null;
  oracle: OracleOptions | null;
  dataDir: string;
  encryptionKey: string | null;
  log: (msg: string, extra?: object) => void;
  oracleKeepAliveMs?: number;
}): Promise<Storage> {
  const sealer = new Sealer(options.encryptionKey);
  if (options.oracle) return OracleStorage.open(options.oracle, sealer, options.log);
  const url = options.databaseUrl;
  if (!url) {
    const storage = new FileStorage(options.dataDir, sealer);
    await storage.init();
    return storage;
  }
  const scheme = url.slice(0, url.indexOf(":")).toLowerCase();
  switch (scheme) {
    case "sqlite":
    case "sqlite3":
      return SqliteStorage.open(url, sealer);
    case "mysql":
    case "mariadb":
      return MySqlStorage.open(url.replace(/^mariadb:/i, "mysql:"), sealer);
    case "postgres":
    case "postgresql":
    case "cockroachdb":
      return PostgresStorage.open(url.replace(/^cockroachdb:/i, "postgresql:"), sealer);
    case "sqlserver":
    case "mssql":
      return SqlServerStorage.open(url, sealer);
    case "oracle":
      return OracleStorage.open({ ...oracleFromUrl(url), keepAliveMs: options.oracleKeepAliveMs ?? 6 * 3_600_000 }, sealer, options.log);
    case "mongodb":
    case "mongodb+srv":
      return MongoStorage.open(url, sealer);
    case "redis":
    case "rediss":
    case "valkey":
    case "valkeys":
      return RedisStorage.open(url.replace(/^valkey(s?):/i, "redis$1:"), sealer, options.log);
  }
  throw new Error(
    "HUB_DATABASE_URL must start with sqlite:, mysql://, mariadb://, postgres://, cockroachdb://, sqlserver://, oracle://, mongodb://, mongodb+srv:// or redis://",
  );
}
