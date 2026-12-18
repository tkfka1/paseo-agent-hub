import assert from "node:assert/strict";
import { test } from "node:test";
import { VersionWatcher, type VersionDeps } from "../server/versions.ts";
import { memoryStorage } from "./helpers.ts";

function setup(over: Partial<VersionDeps> = {}) {
  const sent: Array<{ title: string; body: string; url: string }> = [];
  const hosts = [
    { id: "a", label: "집", status: "online", version: "0.19.1" },
    { id: "b", label: "회사", status: "online", version: "0.20.2" },
    { id: "c", label: "꺼짐", status: "offline", version: "0.1.0" },
  ];
  const providers = { a: [{ provider: "codex", available: true, canUpdate: true, version: "1.2.3" }, { provider: "kiro", available: true, canUpdate: false, version: "9" }], b: [] };
  const deps: VersionDeps = {
    hosts: () => hosts,
    connection: (id) => ({
      daemonInfo: async () => ({ providers: providers[id as "a" | "b"] }),
      maintain: async (_a, p) => (p === "codex" ? { status: "available", versions: ["1.3.0"] } : { status: "current" }),
    }),
    notes: async () => ({ latest: "0.20.2" }),
    send: async (p) => void sent.push(p),
    enabled: () => true,
    log: () => {},
    ...over,
  };
  return { watcher: new VersionWatcher(memoryStorage(), deps), sent };
}

test("an out-of-date Paseo and a newer provider are announced once, in one push", async () => {
  const { watcher, sent } = setup();
  const lines = await watcher.check();
  assert.deepEqual(lines, ["집 Paseo 0.19.1 → 0.20.2", "집 codex 1.2.3 → 1.3.0"]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, "새 버전 2개");
  assert.equal(sent[0].url, "./#/hosts");
  assert.deepEqual(await watcher.check(), [], "the same versions are not announced again");
  assert.equal(sent.length, 1);
});

test("a host that is current, offline, or a provider that cannot update is not mentioned", async () => {
  const { watcher } = setup();
  const text = (await watcher.scan()).map((x) => x.line).join("|");
  assert.ok(!text.includes("회사") && !text.includes("꺼짐") && !text.includes("kiro"), text);
});

test("a still newer release is announced again", async () => {
  let latest = "0.20.2";
  const { watcher, sent } = setup({ notes: async () => ({ latest }) });
  await watcher.check();
  latest = "0.20.3";
  const lines = await watcher.check();
  assert.ok(lines.some((l) => l.includes("→ 0.20.3")), lines.join("|"));
  assert.ok(lines.some((l) => l.startsWith("회사 Paseo 0.20.2")), "the host that was current is now behind");
  assert.equal(sent.length, 2);
});

test("nothing is sent when alerts are off, and nothing is remembered", async () => {
  let on = false;
  const { watcher, sent } = setup({ enabled: () => on });
  assert.deepEqual(await watcher.check(), []);
  assert.equal(sent.length, 0);
  on = true;
  assert.equal((await watcher.check()).length, 2, "switching on later still announces what is out of date");
});

test("a host that fails to answer, or GitHub being unreachable, does not break the check", async () => {
  const { watcher } = setup({
    connection: () => ({ daemonInfo: async () => Promise.reject(new Error("down")), maintain: async () => null }),
    notes: async () => Promise.reject(new Error("offline")),
  });
  assert.deepEqual(await watcher.check(), []);
});

test("stop waits for an in-flight check to persist its state and blocks later checks", async () => {
  const inner = memoryStorage();
  const writes: string[] = [];
  const storage: any = {
    kind: "memory",
    get: inner.get.bind(inner),
    set: async (key: string, value: unknown) => {
      writes.push(key);
      await inner.set(key, value);
    },
    delete: inner.delete.bind(inner),
    close: inner.close.bind(inner),
  };
  let releaseInfo!: () => void;
  let infoStarted!: () => void;
  const started = new Promise<void>((resolve) => (infoStarted = resolve));
  const gate = new Promise<void>((resolve) => (releaseInfo = resolve));
  let pushes = 0;
  const watcher = new VersionWatcher(storage, {
    hosts: () => [{ id: "a", label: "집", status: "online", version: "0.19.1" }],
    connection: () => ({
      daemonInfo: async () => {
        infoStarted();
        await gate;
        return { providers: [] };
      },
      maintain: async () => ({ status: "current" }),
    }),
    notes: async () => ({ latest: "0.20.2" }),
    send: async () => void (pushes += 1),
    enabled: () => true,
    log: () => {},
  });
  const checking = watcher.check();
  await started;
  writes.length = 0;
  let stopped = false;
  const stopping = watcher.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false, "stop waits for the in-flight check");
  releaseInfo();
  await Promise.all([checking, stopping]);
  assert.equal(stopped, true);
  assert.deepEqual(writes, ["versionAlerts"], "the in-flight check persists before stop resolves");
  assert.equal(pushes, 1);
  writes.length = 0;
  assert.deepEqual(await watcher.check(), []);
  assert.deepEqual(writes, [], "a stopped watcher does not scan or write");
});
