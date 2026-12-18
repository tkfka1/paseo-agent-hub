import path from "node:path";
import { parseShutdownTimeoutMs } from "./lifecycle.js";
import { parsePublicUrl } from "./origin.js";

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * `true`, `false`, or a comma-separated list of proxy addresses/CIDRs (Fastify `trustProxy`).
 * Numeric hop counts are rejected because Fastify 5 ignores them (fail-closed), which would disable
 * X-Forwarded-* trust and break same-origin checks behind a proxy.
 */
export function parseTrustProxy(value: string | undefined): boolean | string[] {
  const trimmed = value?.trim();
  if (!trimmed || trimmed === "false") return false;
  if (trimmed === "true") return true;
  if (/^\d+$/.test(trimmed)) {
    throw new RangeError(
      "HUB_TRUST_PROXY must be true, false, or a comma-separated list of proxy addresses/CIDRs; numeric hop counts are not supported (Fastify ignores them)",
    );
  }
  return list(trimmed);
}

export const config = {
  host: process.env.HUB_HOST ?? "0.0.0.0",
  port: Number(process.env.HUB_PORT ?? 8787),
  dataDir: path.resolve(process.env.HUB_DATA_DIR ?? "./data"),
  webDir: path.resolve(process.env.HUB_WEB_DIR ?? path.join(process.cwd(), "dist-web")),
  /** Access token. When unset, one is generated on first start and stored in `<dataDir>/token`. */
  token: process.env.HUB_TOKEN?.trim() || null,
  /** mysql://user:pass@host:3306/db?ssl=true or postgres://…  Unset: JSON files in dataDir. */
  databaseUrl: process.env.HUB_DATABASE_URL?.trim() || null,
  /** Oracle (e.g. Autonomous Database). Set HUB_ORACLE_CONNECT_STRING to use it instead of files. */
  oracle: process.env.HUB_ORACLE_CONNECT_STRING
    ? {
        connectString: process.env.HUB_ORACLE_CONNECT_STRING,
        user: process.env.HUB_ORACLE_USER ?? "",
        password: process.env.HUB_ORACLE_PASSWORD ?? "",
        walletDir: process.env.HUB_ORACLE_WALLET_DIR || undefined,
        walletPassword: process.env.HUB_ORACLE_WALLET_PASSWORD || undefined,
        keepAliveMs: Number(process.env.HUB_ORACLE_KEEPALIVE_HOURS ?? 6) * 3_600_000,
      }
    : null,
  /** Encrypts stored data (daemon passwords) at rest. Strongly recommended with a database. */
  encryptionKey: process.env.HUB_ENCRYPTION_KEY?.trim() || null,
  /** Optional directory for daily JSON snapshots of hosts, groups and memos. */
  backupDir: process.env.HUB_BACKUP_DIR?.trim() || null,
  backupKeep: Math.max(1, Number(process.env.HUB_BACKUP_KEEP ?? 14) || 14),
  /** Optional S3-compatible target (AWS S3, OCI Object Storage, MinIO, R2) for the daily backup. */
  backupS3:
    process.env.HUB_BACKUP_S3_BUCKET?.trim() && process.env.HUB_BACKUP_S3_ACCESS_KEY?.trim() && process.env.HUB_BACKUP_S3_SECRET_KEY?.trim()
      ? {
          endpoint: process.env.HUB_BACKUP_S3_ENDPOINT?.trim() || "https://s3.amazonaws.com",
          region: process.env.HUB_BACKUP_S3_REGION?.trim() || "us-east-1",
          bucket: process.env.HUB_BACKUP_S3_BUCKET.trim(),
          prefix: process.env.HUB_BACKUP_S3_PREFIX?.trim() ?? "agent-hub/",
          accessKeyId: process.env.HUB_BACKUP_S3_ACCESS_KEY.trim(),
          secretAccessKey: process.env.HUB_BACKUP_S3_SECRET_KEY.trim(),
        }
      : null,
  /** Login session lifetime in days. */
  sessionDays: Number(process.env.HUB_SESSION_DAYS ?? 30),
  /** Reverse proxies to trust for the client address and protocol. Off by default. */
  trustProxy: parseTrustProxy(process.env.HUB_TRUST_PROXY),
  /**
   * The hub's address as browsers see it (https://hub.example.com), validated and normalized once at
   * startup (http/https origin only, no path/query/credentials/hash; invalid values fail fast). Passkeys
   * are bound to it and cross-origin Origin checks accept only this origin. Without it passkeys work only
   * on localhost (and 127.0.0.1), where the browser's own address can be trusted.
   */
  publicUrl: parsePublicUrl(process.env.HUB_PUBLIC_URL),
  /** Graceful shutdown watchdog in milliseconds; invalid values fail startup with a clear message. */
  shutdownTimeoutMs: parseShutdownTimeoutMs(process.env.HUB_SHUTDOWN_TIMEOUT_MS),
};
