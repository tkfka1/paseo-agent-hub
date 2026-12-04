import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Where the hub keeps its small state (saved hosts, groups, generated token).
 * Each key holds one JSON document. Backends: files (default), MySQL, PostgreSQL.
 */
export interface Storage {
  readonly kind: string;
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  close(): Promise<void>;
}

/** AES-256-GCM for stored documents, so daemon passwords are not readable in the database. */
class Sealer {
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

class FileStorage implements Storage {
  readonly kind = "file";
  constructor(
    private readonly dir: string,
    private readonly sealer: Sealer,
  ) {}
  private file(key: string) {
    return path.join(this.dir, `${key}.json`);
  }
  async get<T>(key: string): Promise<T | undefined> {
    try {
      return JSON.parse(this.sealer.open((await fs.readFile(this.file(key), "utf8")).trim())) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  async set(key: string, value: unknown): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file(key)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${this.sealer.seal(JSON.stringify(value, null, 2))}\n`, { mode: 0o600 });
    await fs.rename(tmp, this.file(key));
  }
  async close(): Promise<void> {}
}

const TABLE = "agent_hub_kv";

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
  async close(): Promise<void> {
    await this.pool.end();
  }
}

export async function openStorage(options: { databaseUrl: string | null; dataDir: string; encryptionKey: string | null }): Promise<Storage> {
  const sealer = new Sealer(options.encryptionKey);
  const url = options.databaseUrl;
  if (!url) return new FileStorage(options.dataDir, sealer);
  if (/^mysql:\/\//i.test(url)) return MySqlStorage.open(url, sealer);
  if (/^postgres(ql)?:\/\//i.test(url)) return PostgresStorage.open(url, sealer);
  throw new Error("HUB_DATABASE_URL must start with mysql:// or postgres://");
}
