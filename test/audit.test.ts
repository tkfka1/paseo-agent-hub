import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AUDIT_KEY, AuditLog, actorOf } from "../server/audit.ts";
import { auditRoutes } from "../server/routes/audit.ts";
import { memoryStorage } from "./helpers.ts";

test("audit records are newest first, capped, scrubbed of secrets and persisted on flush", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  audit.record({
    action: "host.added",
    actor: "token",
    ip: "10.0.0.1",
    detail: { hostId: "h1", password: "must-not-be-logged", connection: "tcp://pw@host:1", nested: { token: "secret", ok: true } },
  });
  audit.record({ action: "auth.login", actor: "password", ip: "10.0.0.2", detail: { long: "x".repeat(400) } });
  await audit.flush();
  const saved = storage.data.get(AUDIT_KEY) as Array<{ action: string; detail?: Record<string, any> }>;
  assert.equal(saved.length, 2);
  assert.equal(JSON.stringify(saved).includes("must-not-be-logged"), false);
  assert.equal(JSON.stringify(saved).includes("tcp://pw@host:1"), false);
  assert.equal(saved[0].detail?.nested?.token, undefined);
  assert.equal(saved[0].detail?.nested?.ok, true);
  assert.ok((saved[1].detail?.long as string).length <= 301, "long detail values are truncated");
  assert.deepEqual(audit.list().map((e) => e.action), ["auth.login", "host.added"]);
  assert.equal(audit.list(1).length, 1);
  assert.equal(audit.list(1)[0].action, "auth.login");

  const reloaded = new AuditLog(storage);
  await reloaded.load();
  assert.deepEqual(reloaded.list().map((e) => e.action), ["auth.login", "host.added"]);

  for (let i = 0; i < 1005; i++) audit.record({ action: `a.${i}` });
  assert.equal(audit.list(1000).length, 1000);
  assert.equal(audit.list(1)[0].action, "a.1004");
  await audit.flush();
  assert.ok((storage.data.get(AUDIT_KEY) as unknown[]).length <= 1000);
});

test("actorOf distinguishes Bearer scripts from browser sessions", () => {
  assert.equal(actorOf({ headers: { authorization: "Bearer abc" } }), "token");
  assert.equal(actorOf({ headers: { cookie: "agent_hub_session=x" } }), "session");
  assert.equal(actorOf({ headers: {} }), "session");
});

test("/api/audit returns filtered limit and newest first", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  for (let i = 0; i < 5; i++) audit.record({ action: `e.${i}`, actor: "token" });
  const app = Fastify();
  app.setErrorHandler((error: Error & { name?: string }, _request, reply) => {
    void reply.code(error.name === "ZodError" ? 400 : 500).send({ error: error.message });
  });
  await auditRoutes(app, { audit } as never);
  const res = await app.inject({ method: "GET", url: "/api/audit?limit=2" });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().entries.map((e: { action: string }) => e.action), ["e.4", "e.3"]);
  const bad = await app.inject({ method: "GET", url: "/api/audit?limit=5000" });
  assert.equal(bad.statusCode, 400, "limit is validated");
  await app.close();
});

test("a failed audit save warns instead of throwing and keeps the in-memory record", async () => {
  const warnings: string[] = [];
  const storage = memoryStorage();
  storage.set = async () => {
    throw new Error("disk full");
  };
  const audit = new AuditLog(storage, (msg) => warnings.push(msg));
  await audit.load();
  audit.record({ action: "x", actor: "token" });
  await assert.doesNotReject(() => audit.flush());
  assert.match(warnings[0] ?? "", /audit log save failed/);
  assert.equal(audit.list()[0].action, "x");
});
