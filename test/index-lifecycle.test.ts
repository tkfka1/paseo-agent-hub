import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { buildChildEnv } from "../scripts/soak-test-lib.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const TOKEN = "index-lifecycle-token-0123456789";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      if (port === null || !Number.isInteger(port)) {
        server.close();
        reject(new Error("could not determine a free port"));
        return;
      }
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function serverEnv(port: number, dataDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...buildChildEnv({
      env: process.env,
      port,
      dataDir,
      webDir: join(dataDir, "missing-web"),
      token: TOKEN,
    }),
    LOG_LEVEL: "warn",
    HUB_SHUTDOWN_TIMEOUT_MS: "5000",
    ...extra,
  };
}

function startServer(port: number, dataDir: string, extra: Record<string, string> = {}, preload: string | null = null) {
  const args = ["--import", "tsx", ...(preload ? ["--import", preload] : []), "server/index.ts"];
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: serverEnv(port, dataDir, extra),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => (output += String(chunk)));
  child.stderr?.on("data", (chunk) => (output += String(chunk)));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, exit, output: () => output };
}

async function waitForHealth(port: number, server: ReturnType<typeof startServer>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error(`server exited before ready: ${server.output()}`);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server did not become ready: ${server.output()}`);
}

async function waitForExit(exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>, timeoutMs = 10_000) {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      exit,
      new Promise<{ code: null; signal: null; timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ code: null, signal: null, timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test("server fails fast on invalid HUB_SHUTDOWN_TIMEOUT_MS before listening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-invalid-"));
  try {
    for (const value of ["", "abc", "Infinity", "86400001"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "server/index.ts"], {
        cwd: root,
        env: serverEnv(await freePort(), join(dir, "data"), { HUB_SHUTDOWN_TIMEOUT_MS: value }),
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.notEqual(result.status, 0, `invalid timeout ${JSON.stringify(value)} must fail startup`);
      assert.match(`${result.stderr}\n${result.stdout}`, /HUB_SHUTDOWN_TIMEOUT_MS must be a positive integer/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server fails fast on invalid HUB_PUBLIC_URL before listening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-public-url-"));
  try {
    const result = spawnSync(process.execPath, ["--import", "tsx", "server/index.ts"], {
      cwd: root,
      env: serverEnv(await freePort(), join(dir, "data"), { HUB_PUBLIC_URL: "https://hub.example.com/path" }),
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0, "invalid HUB_PUBLIC_URL must fail startup");
    assert.match(`${result.stderr}\n${result.stdout}`, /HUB_PUBLIC_URL must be an http\(s\) origin only/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server fails fast on numeric HUB_TRUST_PROXY hop count before listening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-trust-proxy-"));
  try {
    for (const value of ["0", "1", "2"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "server/index.ts"], {
        cwd: root,
        env: serverEnv(await freePort(), join(dir, "data"), { HUB_TRUST_PROXY: value }),
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.notEqual(result.status, 0, `numeric HUB_TRUST_PROXY=${value} must fail startup`);
      assert.match(
        `${result.stderr}\n${result.stdout}`,
        /HUB_TRUST_PROXY must be true, false, or a comma-separated list of proxy addresses\/CIDRs; numeric hop counts are not supported/,
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server handles SIGTERM gracefully and ignores repeated signals while shutting down", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-sigterm-"));
  const port = await freePort();
  const server = startServer(port, join(dir, "data"));
  try {
    await waitForHealth(port, server);
    server.child.kill("SIGTERM");
    server.child.kill("SIGTERM");
    const result = await waitForExit(server.exit);
    if ("timedOut" in result) {
      server.child.kill("SIGKILL");
      assert.fail(`server did not exit after SIGTERM: ${server.output()}`);
    }
    assert.equal(result.code, 0, `expected graceful exit 0: ${server.output()}`);
    assert.equal(result.signal, null, "repeated SIGTERM must not hit the default signal kill");
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await server.exit;
    await rm(dir, { recursive: true, force: true });
  }
});

test("startup failures are reported through the guarded fatal path and exit non-zero", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-startup-"));
  const blocker = createServer();
  const port = await new Promise<number>((resolve) => {
    blocker.listen(0, "127.0.0.1", () => {
      const address = blocker.address();
      resolve(address && typeof address === "object" ? address.port : 0);
    });
  });
  const server = startServer(port, join(dir, "data"));
  try {
    const result = await waitForExit(server.exit);
    if ("timedOut" in result) {
      server.child.kill("SIGKILL");
      assert.fail(`server did not fail after listen conflict: ${server.output()}`);
    }
    assert.notEqual(result.code, 0);
    assert.match(server.output(), /startup failed/);
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await server.exit;
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("uncaughtException is logged safely and uses the fatal shutdown path with exit 1", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-fatal-"));
  const preload = join(dir, "inject-fatal.mjs");
  await writeFile(preload, 'setTimeout(() => { throw new Error("injected fatal error"); }, 2500);\n');
  const port = await freePort();
  const server = startServer(port, join(dir, "data"), {}, preload);
  try {
    await waitForHealth(port, server);
    const result = await waitForExit(server.exit, 10_000);
    if ("timedOut" in result) {
      server.child.kill("SIGKILL");
      assert.fail(`server did not exit after uncaughtException: ${server.output()}`);
    }
    assert.equal(result.code, 1, `fatal shutdown must exit 1: ${server.output()}`);
    assert.equal(result.signal, null);
    assert.match(server.output(), /uncaught exception/);
    assert.match(server.output(), /injected fatal error/);
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await server.exit;
    await rm(dir, { recursive: true, force: true });
  }
});

// Made read-only with chmod: root writes anyway, so the failure cannot be caused as root.
test("audit strict flush failure during shutdown exits non-zero", { skip: process.getuid?.() === 0 ? "root ignores the read-only folder" : false }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-index-audit-"));
  const dataDir = join(dir, "data");
  const backupDir = join(dir, "backups");
  const port = await freePort();
  const server = startServer(port, dataDir, { HUB_BACKUP_DIR: backupDir });
  let readOnly = false;
  try {
    await waitForHealth(port, server);
    await chmod(dataDir, 0o500);
    readOnly = true;
    const backup = await fetch(`http://127.0.0.1:${port}/api/backup/run`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(backup.status, 200, await backup.text());
    server.child.kill("SIGTERM");
    const result = await waitForExit(server.exit);
    if ("timedOut" in result) {
      server.child.kill("SIGKILL");
      assert.fail(`server did not exit after audit flush failure: ${server.output()}`);
    }
    assert.equal(result.code, 1, `audit flush failure must exit 1: ${server.output()}`);
    assert.match(server.output(), /shutdown step failed/);
    assert.match(server.output(), /"step":"audit"/);
  } finally {
    if (server.child.exitCode === null) server.child.kill("SIGKILL");
    await server.exit;
    if (readOnly) await chmod(dataDir, 0o700);
    await rm(dir, { recursive: true, force: true });
  }
});
