import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { exportBackup, importBackup, parseBackup, runBackup } from "../server/backup.ts";
import { openStorage, Sealer, type Storage } from "../server/storage.ts";

const sample = async (storage: Storage) => {
  await storage.set("hosts", [{ id: "h1", label: "home", connection: "tcp://secret@host:1", enabled: true, createdAt: "2026-12-17T00:00:00.000Z" }]);
  await storage.set("boards", { groups: [{ id: "g1", name: "work", color: "blue" }], assign: {}, notes: {} });
  await storage.set("settings", { notify: { permission: true, finished: true, error: true, updates: true } });
  await storage.set("records-wiki", [{ id: "w1", title: "문서", body: "본문 [[링크]]", content: "본문 [[링크]]", slug: "문서", tag: "", createdAt: "x", updatedAt: "x" }]);
  await storage.set("records-wiki-history", { w1: [{ at: "2026-12-17T00:00:00.000Z", title: "문서", tag: "", content: "이전 본문" }] });
  await storage.set("automation", {
    usageAlert: { enabled: true, threshold: 90 },
    schedules: [{ id: "s1", enabled: true, agent: "h1:a1", text: "보고", time: "09:00", days: [], mode: "queue" }],
    snippets: [],
    timeZone: "Asia/Seoul",
  });
  await storage.set("token", "must-not-be-backed-up");
};

test("restore drill: an encrypted backup restores into a fresh database and re-exports the same data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-drill-"));
  const sealer = new Sealer("drill-key");
  const source = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "source"), encryptionKey: "drill-key", log: () => {} });
  let target: Storage | null = null;
  try {
    await sample(source);
    const backupDir = join(dir, "backups");
    const result = await runBackup(source, sealer, { dir: backupDir, s3: null }, 3);
    const backupText = await readFile(join(backupDir, result.name), "utf8");
    assert.ok(!backupText.includes("secret@"), "daemon passwords are not written in plain text");

    target = await openStorage({
      databaseUrl: `sqlite://${join(dir, "restored.db")}`,
      oracle: null,
      dataDir: join(dir, "unused"),
      encryptionKey: "drill-key",
      log: () => {},
    });
    const parsed = parseBackup(backupText, sealer);
    const written = await importBackup(target, parsed);
    assert.ok(written.includes("hosts") && written.includes("records-wiki"));
    assert.equal(await target.get("token"), undefined, "the login token is never restored from a backup");

    const before = await exportBackup(source);
    const after = await exportBackup(target);
    assert.deepEqual(after.data, before.data, "a fresh restore equals the source for every backed-up key");
    assert.deepEqual(await target.get("hosts"), await source.get("hosts"));
  } finally {
    await source.close();
    await target?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore drill refuses truncated, wrong-key or tampered backups before touching the target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-drill-bad-"));
  const sealer = new Sealer("right-key");
  const source = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "source"), encryptionKey: "right-key", log: () => {} });
  const target = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "target"), encryptionKey: "right-key", log: () => {} });
  try {
    await source.set("hosts", [{ id: "h1", connection: "tcp://host:1" }]);
    const backupDir = join(dir, "backups");
    await runBackup(source, sealer, { dir: backupDir, s3: null }, 1);
    const name = (await readdir(backupDir)).find((f) => f.endsWith(".enc"))!;
    const encrypted = await readFile(join(backupDir, name), "utf8");

    assert.throws(() => parseBackup(encrypted.slice(0, Math.floor(encrypted.length / 2)), sealer), /백업을 열 수 없습니다/, "truncated backup");
    assert.throws(() => parseBackup(encrypted, new Sealer("wrong-key")), /백업을 열 수 없습니다/, "wrong key");
    // Flip a real byte of ciphertext instead of changing a base64 character (which can be padding/unused bits).
    const raw = Buffer.from(encrypted.trim().slice("enc:v1:".length), "base64");
    raw[raw.length - 1] ^= 0xff;
    assert.throws(() => parseBackup(`enc:v1:${raw.toString("base64")}`, sealer), /백업을 열 수 없습니다/, "tampered ciphertext fails authentication");

    await assert.rejects(
      importBackup(target, {
        format: "paseo-agent-hub-backup",
        version: 1,
        createdAt: "2026-12-17T00:00:00.000Z",
        data: { hosts: "not-an-array", boards: { groups: [] } },
      }),
      /hosts/,
    );
    assert.deepEqual((await exportBackup(target)).data, {}, "validation rejected the whole file before any write");
  } finally {
    await source.close();
    await target.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const execFileAsync = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/restore-drill.ts", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));

async function runCli(args: string[], env: Record<string, string> = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--import", "tsx", script, ...args], {
      cwd: root,
      // Node 22 warns that node:sqlite is experimental (24 does not): the test is about what the CLI says.
      env: { ...process.env, NODE_OPTIONS: "--disable-warning=ExperimentalWarning", ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

test("restore-drill CLI restores plain and encrypted backups from an in-memory target", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hub-drill-cli-"));
  const source = await openStorage({ databaseUrl: null, oracle: null, dataDir: join(dir, "source"), encryptionKey: null, log: () => {} });
  try {
    await sample(source);
    const backup = await exportBackup(source);
    const plainPath = join(dir, "plain.json");
    await writeFile(plainPath, JSON.stringify(backup));
    const sealer = new Sealer("cli-key");
    const encPath = join(dir, "enc.json.enc");
    await writeFile(encPath, sealer.seal(JSON.stringify(backup)));

    const plain = await runCli([plainPath], { HUB_ENCRYPTION_KEY: "" });
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /restore drill OK: 6 key\(s\) restored/);
    assert.match(plain.stdout, /\([^)]*\) in \d+ ms/);
    assert.ok(Number(plain.stdout.match(/ in (\d+) ms/)![1]) >= 0, "plain drill timing is a non-negative millisecond value");
    assert.equal(plain.stderr, "");

    const enc = await runCli([encPath], { HUB_ENCRYPTION_KEY: "cli-key" });
    assert.equal(enc.code, 0, enc.stderr);
    assert.match(enc.stdout, /restore drill OK: 6 key\(s\) restored/);
    assert.match(enc.stdout, /\([^)]*\) in \d+ ms/);
    assert.ok(Number.isFinite(Number(enc.stdout.match(/ in (\d+) ms/)![1])), "encrypted drill timing is a finite millisecond value");

    const wrong = await runCli([encPath], { HUB_ENCRYPTION_KEY: "other-key" });
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /백업을 열 수 없습니다/);
    assert.doesNotMatch(wrong.stderr, /\n\s+at /, "no raw stack trace");

    const badPath = join(dir, "bad.json");
    await writeFile(badPath, "{}");
    const bad = await runCli([badPath], { HUB_ENCRYPTION_KEY: "" });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /백업 파일이 아닙니다/);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);

    const tampered = JSON.parse(JSON.stringify(backup));
    tampered.data.hosts[0].label = "tampered";
    const tamperedPlainPath = join(dir, "tampered.json");
    await writeFile(tamperedPlainPath, JSON.stringify(tampered));
    const tamperedPlain = await runCli([tamperedPlainPath], { HUB_ENCRYPTION_KEY: "" });
    assert.equal(tamperedPlain.code, 1);
    assert.match(tamperedPlain.stderr, /손상/);
    assert.doesNotMatch(tamperedPlain.stderr, /\n\s+at /);

    const tamperedEncPath = join(dir, "tampered.json.enc");
    await writeFile(tamperedEncPath, sealer.seal(JSON.stringify(tampered)));
    const tamperedEnc = await runCli([tamperedEncPath], { HUB_ENCRYPTION_KEY: "cli-key" });
    assert.equal(tamperedEnc.code, 1);
    assert.match(tamperedEnc.stderr, /손상/);
    assert.doesNotMatch(tamperedEnc.stderr, /\n\s+at /);
  } finally {
    await source.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("restore-drill CLI help, usage errors and missing files are concise", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /usage: npm run drill:restore/);
  assert.equal(help.stderr, "");

  const missingArg = await runCli([]);
  assert.equal(missingArg.code, 1);
  assert.equal(missingArg.stdout, "");
  assert.match(missingArg.stderr, /usage:/);

  const extraArg = await runCli(["--help", "extra"]);
  assert.equal(extraArg.code, 2);
  assert.match(extraArg.stderr, /unexpected argument/);

  const missingFile = await runCli(["/nonexistent/agent-hub-backup.json"]);
  assert.equal(missingFile.code, 1);
  assert.match(missingFile.stderr, /ENOENT/);
  assert.doesNotMatch(missingFile.stderr, /\n\s+at /);
});
