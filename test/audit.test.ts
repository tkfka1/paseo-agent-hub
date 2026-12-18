import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AUDIT_KEY, AUDIT_LIMIT, AuditLog, actorOf, recordAudit } from "../server/audit.ts";
import { auditRoutes } from "../server/routes/audit.ts";
import { authRoutes } from "../server/routes/auth.ts";
import { TokenAuth, SESSION_COOKIE } from "../server/auth.ts";
import { PUBLIC_API, registerApiAuth } from "../server/http.ts";
import type { Storage } from "../server/storage.ts";
import { memoryStorage } from "./helpers.ts";

test("audit records are newest first, copied, capped, scrubbed of secrets and persisted on flush", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  audit.record({
    action: "host.added",
    actor: "token",
    ip: "10.0.0.1",
    detail: {
      hostId: "h1",
      password: "must-not-be-logged",
      connection: "tcp://pw@host:1",
      apiKey: "sk-secret-value",
      api_key: "sk-other-value",
      privateKey: "-----BEGIN PRIVATE KEY-----",
      nested: { token: "secret", ok: true, bearer: "abc", dsn: "postgres://u:p@db/x" },
    },
  });
  audit.record({ action: "auth.login", actor: "password", ip: "10.0.0.2", detail: { long: "x".repeat(400) } });
  await audit.flush();
  const saved = storage.data.get(AUDIT_KEY) as Array<{ id: string; action: string; detail?: Record<string, any> }>;
  assert.equal(saved.length, 2);
  assert.match(saved[0].id, /^a_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, "entry id keeps the full UUID");
  const serialized = JSON.stringify(saved);
  for (const secret of ["must-not-be-logged", "tcp://pw@host:1", "sk-secret-value", "sk-other-value", "PRIVATE KEY", "secret", "postgres://u:p@db/x"]) {
    assert.equal(serialized.includes(secret), false, `secret ${secret} is not stored`);
  }
  assert.equal(saved[0].detail?.password, undefined);
  assert.equal(saved[0].detail?.connection, undefined);
  assert.equal(saved[0].detail?.nested?.token, undefined);
  assert.equal(saved[0].detail?.nested?.ok, true);
  assert.ok((saved[1].detail?.long as string).length <= 301, "long detail values are truncated");
  assert.deepEqual(audit.list().map((e) => e.action), ["auth.login", "host.added"]);
  assert.equal(audit.list(1).length, 1);
  assert.equal(audit.list(1)[0].action, "auth.login");
  assert.equal(audit.list(Number.NaN).length, 2, "NaN limit falls back to a bounded default");

  const returned = audit.list();
  returned[0].action = "mutated";
  (returned[0] as { detail?: Record<string, unknown> }).detail = { changed: true };
  assert.equal(audit.list()[0].action, "auth.login", "list returns copies, not internal references");

  const reloaded = new AuditLog(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.list().map((e) => e.action), ["auth.login", "host.added"]);

  for (let i = 0; i < 1005; i++) audit.record({ action: `a.${i}` });
  assert.equal(audit.list(1000).length, 1000);
  assert.equal(audit.list(1)[0].action, "a.1004");
  await audit.flush();
  assert.ok((storage.data.get(AUDIT_KEY) as unknown[]).length <= 1000);
});

test("value-pattern redaction covers ordinary keys, arrays, commands, URLs and token shapes", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  audit.record({
    action: "permission.responded",
    actor: "session",
    detail: {
      note: "postgres://user:supersecret@db.example:5432/prod?sslmode=require",
      header: "Authorization: Bearer abcdef0123456789abcdef",
      basic: "Basic dXNlcjpwYXNz",
      query: "https://example.test/path?token=querysecret&ok=1",
      command: "curl --token flagsecret https://example.test",
      envLike: "PASSWORD=envsecret",
      github: "ghp_abcdefghijklmnopqrstuvwx123456",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureXYZ123",
      values: ["ok", "Bearer arraysecretvalue", { nested: "secret=arrayobjsecret" }],
      big: 12345678901234567890n,
      fn: () => "not serializable",
      date: new Date("2026-12-17T00:00:00.000Z"),
      map: new Map([["secret", "mapsecret"]]),
    },
  });
  await audit.flush();
  const entry = audit.list()[0];
  const serialized = JSON.stringify(entry);
  for (const secret of ["supersecret", "abcdef0123456789", "dXNlcjpwYXNz", "querysecret", "flagsecret", "envsecret", "ghp_abcdefghijklmnopqrstuvwx123456", "signatureXYZ123", "arraysecretvalue", "arrayobjsecret", "mapsecret"]) {
    assert.equal(serialized.includes(secret), false, `${secret} is redacted`);
  }
  assert.equal(entry.detail?.note, "postgres://[redacted]@db.example:5432/prod?sslmode=require");
  assert.equal((entry.detail?.values as string[])[0], "ok");
  assert.equal(entry.detail?.big, "12345678901234567890");
  assert.equal(entry.detail?.fn, "[function]");
  assert.equal(entry.detail?.map, "[non-plain]");
  assert.equal(entry.detail?.date, "2026-12-17T00:00:00.000Z");
});

test("underscore-prefixed secret names and short Bearer/Basic credentials are redacted", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  audit.record({
    action: "test.redaction",
    actor: "token",
    detail: {
      text: [
        "client_secret=oscar",
        "CLIENT_SECRET=uppersecret",
        "access_token=accesstok",
        "refresh_token=refreshtok",
        "id_token=idtok",
        "secret_key=secretkeyval",
        "my_password=mypw",
        "pwd=pwdval",
        "access_key=accesskeyval",
        "Authorization: Bearer abc",
        "Basic xy",
      ].join(" "),
      my_password: "objectpassword",
      pwd: "objectpwd",
      access_key: "objectaccess",
      secret_key: "objectsecret",
    },
  });
  await audit.flush();
  const stored = storage.data.get(AUDIT_KEY) as Array<{ detail?: Record<string, unknown> }>;
  const serialized = JSON.stringify(stored);
  for (const secret of [
    "oscar",
    "uppersecret",
    "accesstok",
    "refreshtok",
    "idtok",
    "secretkeyval",
    "mypw",
    "pwdval",
    "accesskeyval",
    "objectpassword",
    "objectpwd",
    "objectaccess",
    "objectsecret",
  ]) {
    assert.equal(serialized.includes(secret), false, `secret ${secret} is not stored`);
  }
  const detailText = String(stored[0].detail?.text);
  assert.equal(detailText.includes("abc"), false, "short Bearer credential abc is not stored");
  assert.equal(detailText.includes("xy"), false, "short Basic credential xy is not stored");
  assert.equal(detailText.includes("Bearer abc"), false, "short Bearer header is redacted");
  assert.equal(detailText.includes("Basic xy"), false, "short Basic header is redacted");
  assert.equal(stored[0].detail?.my_password, undefined);
  assert.equal(stored[0].detail?.pwd, undefined);
  assert.equal(stored[0].detail?.access_key, undefined);
  assert.equal(stored[0].detail?.secret_key, undefined);
});

test("record handles circular objects, throwing getters/proxies, __proto__ and non-JSON values without throwing", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  const circular: Record<string, unknown> = { ok: true };
  circular.self = circular;
  const poisoned = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, "boom", { enumerable: true, get() { throw new Error("getter boom"); } });
  Object.defineProperty(throwingGetter, "fine", { enumerable: true, value: "visible" });
  const proxy = new Proxy({}, { ownKeys() { throw new Error("proxy keys"); }, getPrototypeOf() { throw new Error("proxy proto"); } });
  const inputProxy = new Proxy({ action: "x", actor: "token", detail: { ok: true } }, { get(target, key) { if (key === "detail") throw new Error("input getter"); return (target as any)[key]; } });

  assert.doesNotThrow(() => {
    audit.record({ action: "test.circular", actor: "token", detail: { circular, poison: poisoned, throwingGetter, proxy, undefinedValue: undefined, nan: Number.NaN } });
    audit.record(inputProxy as never);
  });
  await audit.flush();
  const entries = audit.list();
  assert.equal(entries[0].action, "x", "getter failure in detail still records the baseline entry");
  const circularEntry = entries.find((entry) => entry.action === "test.circular")!;
  assert.equal(circularEntry.detail?.circular && (circularEntry.detail.circular as any).self, "[circular]");
  assert.equal(circularEntry.detail?.poison && (circularEntry.detail.poison as any).safe, 1);
  assert.equal(({} as any).polluted, undefined, "no prototype pollution through __proto__");
  assert.equal(Object.getPrototypeOf(circularEntry.detail?.poison), Object.prototype);
  assert.equal(circularEntry.detail?.proxy, "[unreadable]");
  assert.equal(circularEntry.detail?.nan, "NaN");
  const getter = circularEntry.detail?.throwingGetter as Record<string, unknown>;
  assert.equal(getter.fine, "visible");
  assert.equal(getter.boom, undefined);
});

test("malformed, non-array, unreadable and oversized stored audit logs are sanitized with warnings", async () => {
  const storage = memoryStorage();
  await storage.set(AUDIT_KEY, { not: "an array" });
  let warnings: string[] = [];
  const nonArray = new AuditLog(storage, (msg) => warnings.push(msg));
  await nonArray.load();
  assert.deepEqual(nonArray.list(), []);
  assert.ok(warnings.some((w) => /not an array/.test(w)));

  await storage.set(AUDIT_KEY, [
    { id: "ok-1", at: "2026-12-17T00:00:00.000Z", action: "a.1", actor: "token", detail: { note: "Bearer storedsecretvalue" } },
    { id: "bad-date", at: "not-a-date", action: "a.2", actor: "token" },
    { id: "bad-detail", at: "2026-12-17T00:00:00.000Z", action: "a.3", actor: "token", detail: "x" },
    null,
    "string",
    { id: "ok-2", at: "2026-12-17T00:01:00.000Z", action: "a.4", actor: "token" },
  ]);
  warnings = [];
  const mixed = new AuditLog(storage, (msg) => warnings.push(msg));
  await mixed.load();
  assert.deepEqual(mixed.list(), [], "a mixed array with invalid entries fails closed instead of loading a subset");
  assert.ok(warnings.some((w) => /invalid stored record/.test(w)));
  assert.equal((storage.data.get(AUDIT_KEY) as unknown[]).length, 6, "mixed stored array is preserved");

  await storage.set(AUDIT_KEY, [
    { id: "ok-1", at: "2026-12-17T00:00:00.000Z", action: "a.1", actor: "token", detail: { note: "Bearer storedsecretvalue" } },
  ]);
  warnings = [];
  const scrubbed = new AuditLog(storage, (msg) => warnings.push(msg));
  await scrubbed.load();
  assert.equal(JSON.stringify(scrubbed.list()).includes("storedsecretvalue"), false, "loaded details are scrubbed again");

  const many = Array.from({ length: AUDIT_LIMIT + 5 }, (_, i) => ({ id: `id-${i}`, at: "2026-12-17T00:00:00.000Z", action: `a.${i}`, actor: "token" }));
  await storage.set(AUDIT_KEY, many);
  warnings = [];
  const capped = new AuditLog(storage, (msg) => warnings.push(msg));
  await capped.load();
  assert.equal(capped.list(AUDIT_LIMIT).length, AUDIT_LIMIT);
  assert.equal(capped.list(1)[0].action, `a.${AUDIT_LIMIT + 4}`, "newest entries are kept on load");
  assert.ok(warnings.some((w) => /trimmed/.test(w)));

  const failing = memoryStorage();
  failing.get = async () => {
    throw new Error("decrypt failed for postgres://u:pw@host/db");
  };
  warnings = [];
  const unreadable = new AuditLog(failing, (msg) => warnings.push(msg));
  await assert.doesNotReject(() => unreadable.load());
  assert.deepEqual(unreadable.list(), []);
  assert.ok(warnings.some((w) => /could not be loaded/.test(w)));
  assert.equal(warnings.join(" ").includes("pw@host"), false, "load warning redacts connection secrets");
});

test("failed audit load does not clobber stored history and retries before saving", async () => {
  const inner = memoryStorage();
  const existing = { id: "old-entry", at: "2026-12-17T00:00:00.000Z", action: "host.added", actor: "token" };
  await inner.set(AUDIT_KEY, [existing]);
  let failGet = true;
  let writes = 0;
  const storage: Storage = {
    kind: "flaky",
    async get<T>(key: string): Promise<T | undefined> {
      if (key === AUDIT_KEY && failGet) throw new Error("temporary read failure");
      return inner.get<T>(key);
    },
    async set(key, value) {
      writes += 1;
      await inner.set(key, value);
    },
    delete: (key) => inner.delete(key),
    close: () => inner.close(),
  };
  const warnings: string[] = [];
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  assert.ok(warnings.some((warning) => /could not be loaded/.test(warning)));
  audit.record({ action: "auth.login", actor: "token" });
  await audit.flush();
  assert.equal(writes, 0, "a failed load does not overwrite the stored log");
  assert.deepEqual((await inner.get<Array<{ id: string }>>(AUDIT_KEY))?.map((entry) => entry.id), ["old-entry"]);

  failGet = false;
  await audit.flush();
  assert.equal(writes, 1);
  const saved = await inner.get<Array<{ action: string }>>(AUDIT_KEY);
  assert.deepEqual(saved?.map((entry) => entry.action), ["host.added", "auth.login"], "successful retry merges existing history with pending records");
});

test("corrupt stored audit value is preserved instead of being overwritten by a new record", async () => {
  const storage = memoryStorage();
  await storage.set(AUDIT_KEY, { corrupt: "forensic-data" });
  const warnings: string[] = [];
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  audit.record({ action: "auth.login", actor: "token" });
  await audit.flush();
  assert.deepEqual(storage.data.get(AUDIT_KEY), { corrupt: "forensic-data" });
  assert.ok(warnings.some((warning) => /not an array/.test(warning)));
});

test("corrupt audit arrays with invalid entries are preserved fail-closed until valid data is restored", async () => {
  const storage = memoryStorage();
  const allInvalid = [{ invalid: "forensic-data" }, null];
  await storage.set(AUDIT_KEY, allInvalid);
  const warnings: string[] = [];
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  assert.deepEqual(audit.list(), []);
  assert.ok(warnings.some((warning) => /invalid stored record/.test(warning)));
  audit.record({ action: "auth.login", actor: "token" });
  await audit.flush();
  assert.deepEqual(storage.data.get(AUDIT_KEY), allInvalid, "all-invalid stored array is preserved");
  assert.deepEqual(audit.list().map((entry) => entry.action), ["auth.login"], "pending record stays in memory");

  const validStored = { id: "old-entry", at: "2026-12-17T00:00:00.000Z", action: "host.added", actor: "token" };
  const mixed = [validStored, { invalid: "forensic-data" }];
  await storage.set(AUDIT_KEY, mixed);
  await audit.flush();
  assert.deepEqual(storage.data.get(AUDIT_KEY), mixed, "mixed array is preserved while it still contains invalid entries");

  await storage.set(AUDIT_KEY, [validStored]);
  await audit.flush();
  const saved = storage.data.get(AUDIT_KEY) as Array<{ action: string }>;
  assert.deepEqual(saved.map((entry) => entry.action), ["host.added", "auth.login"], "successful retry merges restored history with pending records");
});

test("actorOf only labels a request as token when the credential actually authenticates", async () => {
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const sessionValue = auth.issueSession().value;
  assert.equal(actorOf({ headers: { authorization: "Bearer abc" } }), "session", "without auth context a raw header is not trusted");
  assert.equal(actorOf({ headers: { authorization: "Bearer abc" } }, auth), "session", "an invalid Bearer header does not become token");
  assert.equal(actorOf({ headers: { cookie: `${SESSION_COOKIE}=${sessionValue}` } }, auth), "session");
  assert.equal(actorOf({ headers: { authorization: `Bearer ${"t".repeat(24)}` } }, auth), "token");
  assert.equal(actorOf({ headers: { authorization: `bEaReR ${"t".repeat(24)}` } }, auth), "token", "scheme is case-insensitive");
  assert.equal(actorOf({ headers: { authorization: [`Bearer ${"t".repeat(24)}`] } }, auth), "token", "header arrays are handled");
  assert.equal(
    actorOf({ headers: { cookie: `${SESSION_COOKIE}=${sessionValue}`, authorization: "Bearer spoofed" } }, auth),
    "session",
    "invalid Authorization header with a valid cookie is labeled session",
  );
  assert.equal(
    actorOf({ headers: { authorization: [`Bearer ${"t".repeat(24)}`, `Bearer ${"x".repeat(24)}`] } }, auth),
    "session",
    "conflicting duplicate Bearer headers are rejected",
  );
  assert.equal(auth.isAuthorized({ authorization: `bEaReR ${"t".repeat(24)}` }), true);
  assert.equal(auth.isAuthorized({ authorization: [`Bearer ${"t".repeat(24)}`] }), true);
  assert.equal(auth.isAuthorized({ cookie: `${SESSION_COOKIE}=${sessionValue}`, authorization: "Bearer spoofed" }), true, "valid cookie still authorizes");
});

test("/api/audit is protected, returns filtered limit/newest first and no-store", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  for (let i = 0; i < 5; i++) audit.record({ action: `e.${i}`, actor: "token" });
  await audit.flush();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    app.setErrorHandler((error: Error & { name?: string }, _request, reply) => {
      void reply.code(error.name === "ZodError" ? 400 : 500).send({ error: error.message });
    });
    assert.equal(PUBLIC_API.has("/api/audit"), false, "audit endpoint is not public");
    registerApiAuth(app, auth);
    await auditRoutes(app, { audit } as never);
    const unauth = await app.inject({ method: "GET", url: "/api/audit" });
    assert.equal(unauth.statusCode, 401);
    const tokenRes = await app.inject({ method: "GET", url: "/api/audit?limit=2", headers: { authorization: `Bearer ${"t".repeat(24)}` } });
    assert.equal(tokenRes.statusCode, 200);
    assert.equal(tokenRes.headers["cache-control"], "no-store");
    assert.deepEqual(tokenRes.json().entries.map((e: { action: string }) => e.action), ["e.4", "e.3"]);
    const session = auth.issueSession().value;
    const cookieRes = await app.inject({ method: "GET", url: "/api/audit?limit=1", headers: { cookie: `${SESSION_COOKIE}=${session}` } });
    assert.equal(cookieRes.statusCode, 200);
    assert.equal(cookieRes.headers["cache-control"], "no-store");
    assert.equal(cookieRes.json().entries.length, 1);
    const bad = await app.inject({ method: "GET", url: "/api/audit?limit=5000", headers: { authorization: `Bearer ${"t".repeat(24)}` } });
    assert.equal(bad.statusCode, 400, "limit is validated");
    const nan = await app.inject({ method: "GET", url: "/api/audit?limit=abc", headers: { authorization: `Bearer ${"t".repeat(24)}` } });
    assert.equal(nan.statusCode, 400, "non-numeric limit is validated");
  } finally {
    await app.close();
  }
});

test("logout only audits when a real session is revoked and cannot be flooded anonymously", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  const app = Fastify();
  try {
    await authRoutes(app, { auth, storage, audit });
    for (let i = 0; i < 5; i++) {
      const res = await app.inject({ method: "POST", url: "/api/logout", headers: { authorization: `bEaReR ${"t".repeat(24)}` } });
      assert.equal(res.statusCode, 200);
    }
    await app.inject({ method: "POST", url: "/api/logout", headers: { cookie: `${SESSION_COOKIE}=forged` } });
    assert.equal(audit.list().filter((e) => e.action === "auth.logout").length, 0, "unauthenticated logout attempts are not audited");

    const session = auth.issueSession().value;
    const first = await app.inject({
      method: "POST",
      url: "/api/logout",
      headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session)}`, authorization: "Bearer invalid-spoof" },
    });
    assert.equal(first.statusCode, 200);
    const logouts = audit.list().filter((e) => e.action === "auth.logout");
    assert.equal(logouts.length, 1);
    assert.equal(logouts[0].actor, "session", "actor comes from the valid credential that authenticated");
    for (let i = 0; i < 5; i++) {
      await app.inject({ method: "POST", url: "/api/logout", headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(session)}` } });
    }
    assert.equal(audit.list().filter((e) => e.action === "auth.logout").length, 1, "revoked session logout is not audited again");
    await audit.flush();
  } finally {
    await app.close();
  }
});

test("recordAudit isolates a throwing audit implementation", () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    assert.doesNotThrow(() =>
      recordAudit(
        {
          record() {
            throw new Error("audit down for token=supersecret");
          },
        },
        { action: "x", actor: "token" },
      ),
    );
    assert.ok(logged.some((line) => /record failed/.test(line)));
    assert.equal(logged.join(" ").includes("supersecret"), false, "isolated audit errors are redacted");
    assert.doesNotThrow(() => recordAudit(undefined, { action: "x" }));
  } finally {
    console.error = original;
  }
});

test("a failed audit save warns instead of throwing and keeps the in-memory record", async () => {
  const warnings: string[] = [];
  const storage = memoryStorage();
  let calls = 0;
  storage.set = async () => {
    calls += 1;
    throw new Error("disk full for postgres://u:secret@host/db");
  };
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  audit.record({ action: "x", actor: "token" });
  await assert.doesNotReject(() => audit.flush());
  assert.match(warnings[0] ?? "", /audit log save failed/);
  assert.equal(warnings.join(" ").includes("secret@host"), false, "save warning redacts storage error secrets");
  assert.equal(audit.list()[0].action, "x");
  await audit.flush();
  assert.equal(calls, 2, "failed save is retried on flush instead of being considered saved");
});

test("a throwing warning handler and transient storage failure do not break the save chain or later records", async () => {
  const storage = memoryStorage();
  let fail = true;
  let writes = 0;
  storage.set = async (key, value) => {
    writes += 1;
    if (fail) throw new Error("temporary failure");
    storage.data.set(key, structuredClone(value));
  };
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
  try {
    const audit = new AuditLog(storage, () => {
      throw new Error("warning handler failed");
    });
    await audit.load();
    audit.record({ action: "first", actor: "token" });
    await assert.doesNotReject(() => audit.flush());
    fail = false;
    audit.record({ action: "second", actor: "token" });
    await assert.doesNotReject(() => audit.flush());
    assert.equal(writes, 2, "retry writes the combined snapshot once successful");
    const saved = storage.data.get(AUDIT_KEY) as Array<{ action: string }>;
    assert.deepEqual(saved.map((e) => e.action), ["first", "second"]);
    assert.ok(logs.some((line) => /warning handler failed/.test(line)));
  } finally {
    console.error = original;
  }
});

test("flush writes only changed snapshots and debounced saves persist once", async () => {
  const storage = memoryStorage();
  let writes = 0;
  const originalSet = storage.set;
  storage.set = async (key, value) => {
    writes += 1;
    await originalSet(key, value);
  };
  const audit = new AuditLog(storage);
  await audit.load();
  await audit.flush();
  assert.equal(writes, 0, "unchanged/empty flush does not write");
  audit.record({ action: "a", actor: "token" });
  audit.record({ action: "b", actor: "token" });
  await audit.flush();
  await audit.flush();
  assert.equal(writes, 1, "no extra write after the snapshot is already saved");
  const saved = storage.data.get(AUDIT_KEY) as Array<{ action: string }>;
  assert.deepEqual(saved.map((e) => e.action), ["a", "b"]);
});

test("strict flush loops until entries recorded during an in-flight save are persisted", async () => {
  const storage = memoryStorage();
  const originalSet = storage.set;
  let writes = 0;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const firstStartedPromise = new Promise<void>((resolve) => (firstStarted = resolve));
  const firstGate = new Promise<void>((resolve) => (releaseFirst = resolve));
  storage.set = async (key, value) => {
    writes += 1;
    if (writes === 1) {
      firstStarted();
      await firstGate;
    }
    await originalSet(key, value);
  };
  const audit = new AuditLog(storage);
  await audit.load();
  audit.record({ action: "first", actor: "token" });
  const flushing = audit.flushStrict();
  await firstStartedPromise;
  audit.record({ action: "second", actor: "token" });
  releaseFirst();
  await flushing;
  assert.equal(writes, 2, "strict flush writes the newer snapshot after the in-flight save");
  const saved = storage.data.get(AUDIT_KEY) as Array<{ action: string }>;
  assert.deepEqual(saved.map((entry) => entry.action), ["first", "second"]);
  audit.record({ action: "third", actor: "token" });
  await audit.flush({ strict: true });
  assert.deepEqual((storage.data.get(AUDIT_KEY) as Array<{ action: string }>).map((entry) => entry.action), ["first", "second", "third"]);
});

test("strict flush surfaces persistent storage failures while non-strict flush stays non-throwing", async () => {
  const storage = memoryStorage();
  let calls = 0;
  storage.set = async () => {
    calls += 1;
    throw new Error("disk full for postgres://u:secret@host/db");
  };
  const warnings: string[] = [];
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  audit.record({ action: "important", actor: "token" });
  await assert.rejects(
    () => audit.flushStrict(3),
    (error: unknown) => error instanceof Error && /audit log flush failed after 3 attempt/.test(error.message) && !/secret@host/.test(error.message),
  );
  assert.equal(calls, 3, "strict flush retries are bounded");
  assert.equal(audit.list()[0].action, "important", "record is preserved in memory");
  await assert.doesNotReject(() => audit.flush());
  assert.equal(calls, 4, "non-strict flush still attempts once and resolves");
});
