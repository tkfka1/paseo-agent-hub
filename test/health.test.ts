import { after, test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { createReadinessProbe, readiness, registerReadyzRoute } from "../server/health.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";

// The probe's timers do not keep a process alive (right for the server, which has its own listener).
// Node 22 ends a test run that has only those left while a hung read is still being waited for: hold it.
const keepAlive = setInterval(() => undefined, 1000);
after(() => clearInterval(keepAlive));

const deferred = <T = void,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
};

const storageWithGet = (get: Storage["get"], kind = "secret-db"): Storage => {
  const base = memoryStorage();
  return { ...base, kind, get };
};

test("readiness reports ok when storage answers", async () => {
  const storage = memoryStorage();
  await storage.set("settings", { theme: "dark" });
  assert.deepEqual(await readiness(storage), { ok: true, storage: "memory" });
});

test("readiness hides storage error details and reports them only through onFailure", async () => {
  const raw = "postgres://hub:supersecret@db.internal:5432/hub?walletPassword=topsecret path=/data/private";
  const failures: Array<{ code: string; error: unknown }> = [];
  const storage = storageWithGet(async () => {
    throw new Error(raw);
  });
  const result = await readiness(storage, { onFailure: (failure) => failures.push(failure) });
  assert.deepEqual(result, { ok: false, storage: "secret-db", error: "storage_unavailable" });
  assert.ok(!JSON.stringify(result).includes("supersecret") && !JSON.stringify(result).includes("db.internal"), "no raw details in result");
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, "storage_unavailable");
  assert.match(String(failures[0].error), /supersecret/);
});

test("readiness handles non-Error rejections and closed storage as generic unavailable", async () => {
  const failures: Array<{ code: string; error: unknown }> = [];
  const nonError = storageWithGet((() => Promise.reject("closed")) as Storage["get"]);
  assert.deepEqual(await readiness(nonError, { onFailure: (f) => failures.push(f) }), { ok: false, storage: "secret-db", error: "storage_unavailable" });
  assert.equal(failures[0].error, "closed");

  let closed = false;
  const base = memoryStorage();
  const closedStorage: Storage = {
    ...base,
    async get<T>(key: string) {
      if (closed) throw new Error("storage closed");
      return base.get<T>(key);
    },
    async close() {
      closed = true;
      await base.close();
    },
  };
  await closedStorage.close();
  assert.deepEqual(await readiness(closedStorage), { ok: false, storage: "memory", error: "storage_unavailable" });
});

test("readiness times out a hung storage read and clears its timer", async () => {
  let calls = 0;
  const storage = storageWithGet((() => {
    calls++;
    return new Promise<undefined>(() => {});
  }) as Storage["get"]);
  const failures: Array<{ code: string; error: unknown }> = [];
  const started = performance.now();
  const result = await readiness(storage, { timeoutMs: 30, onFailure: (f) => failures.push(f) });
  assert.deepEqual(result, { ok: false, storage: "secret-db", error: "storage_timeout" });
  assert.ok(performance.now() - started < 500, "returns promptly after the timeout");
  assert.equal(calls, 1);
  assert.equal(failures[0].code, "storage_timeout");
  assert.match(String(failures[0].error), /timed out/);
});

test("concurrent probes share one in-flight storage read", async () => {
  const gate = deferred<undefined>();
  let calls = 0;
  const storage = storageWithGet((() => {
    calls++;
    return gate.promise;
  }) as Storage["get"]);
  const probe = createReadinessProbe(storage, { timeoutMs: 1000 });
  const first = probe.check();
  const second = probe.check();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, "both callers share the same read");
  gate.resolve(undefined);
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: true, storage: "secret-db" },
    { ok: true, storage: "secret-db" },
  ]);
});

test("a timed-out probe keeps the single-flight gate until the hung read settles and does not start another query", async () => {
  const gate = deferred<undefined>();
  let calls = 0;
  const failures: Array<{ code: string; error: unknown }> = [];
  const storage = storageWithGet((() => {
    calls++;
    return gate.promise;
  }) as Storage["get"]);
  const probe = createReadinessProbe(storage, { timeoutMs: 40, onFailure: (f) => failures.push(f) });

  assert.deepEqual(await probe.check(), { ok: false, storage: "secret-db", error: "storage_timeout" });
  assert.equal(calls, 1);
  assert.equal(failures.length, 1);

  // A later sequential poll while the same read is still hung returns immediately, starts no query and logs no duplicate.
  const started = performance.now();
  assert.deepEqual(await probe.check(), { ok: false, storage: "secret-db", error: "storage_timeout" });
  assert.ok(performance.now() - started < 30, "the poll returns immediately instead of waiting another timeout");
  assert.equal(calls, 1, "the hung read remains the single-flight gate");
  assert.equal(failures.length, 1, "the timeout is logged once per hung read");

  gate.resolve(undefined);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await probe.check(), { ok: true, storage: "secret-db" }, "after the old read settles a fresh probe runs");
  assert.equal(calls, 2);
});

test("/readyz returns 200 with no-store and a useful body", async () => {
  const app = Fastify();
  await registerReadyzRoute(app, { storage: memoryStorage() });
  try {
    const res = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(res.json(), { ok: true, storage: "memory" });
  } finally {
    await app.close();
  }
});

test("/readyz returns redacted 503 for storage failures, logs details server-side and sets no-store", async () => {
  const app = Fastify();
  const logs: Array<{ message: string; extra?: Record<string, unknown> }> = [];
  const secret = "password=topsecret host=db.internal walletPassword=wallet-secret";
  await registerReadyzRoute(app, {
    storage: storageWithGet(async () => {
      throw new Error(secret);
    }),
    log: (message, extra) => logs.push({ message, extra }),
  });
  try {
    const res = await app.inject({ method: "GET", url: "/readyz" });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(res.json(), { ok: false, storage: "secret-db", error: "storage_unavailable" });
    assert.doesNotMatch(res.body, /topsecret|db\.internal|wallet-secret|password/);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].message, "readiness check failed");
    assert.equal(logs[0].extra?.code, "storage_unavailable");
    assert.match(String(logs[0].extra?.error), /topsecret/);
  } finally {
    await app.close();
  }
});

test("/readyz returns bounded 503 storage_timeout for a hung read", async () => {
  const app = Fastify();
  const logs: Array<Record<string, unknown> | undefined> = [];
  await registerReadyzRoute(app, {
    storage: storageWithGet((() => new Promise<undefined>(() => {})) as Storage["get"]),
    timeoutMs: 25,
    log: (_message, extra) => logs.push(extra),
  });
  try {
    const started = performance.now();
    const res = await app.inject({ method: "GET", url: "/readyz" });
    assert.ok(performance.now() - started < 500);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.deepEqual(res.json(), { ok: false, storage: "secret-db", error: "storage_timeout" });
    assert.equal(logs[0]?.code, "storage_timeout");
  } finally {
    await app.close();
  }
});
