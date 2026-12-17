import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { AuditLog } from "../server/audit.ts";
import { AutoApprover, type AutoRule } from "../server/autoapprove.ts";
import { autoapproveRoutes } from "../server/routes/autoapprove.ts";
import { FavoritesController } from "../server/controller.ts";
import { BoardStore } from "../server/boards.ts";
import type { AgentView } from "../server/views.ts";
import { memoryStorage } from "./helpers.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rule: AutoRule = { id: "r1", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "2026-12-17T00:00:00.000Z" };
const request = (id: string, path = `/tmp/${id}`) => ({ id, kind: "tool", name: "Read", input: { file_path: path } });
const agent = (permissions: unknown[], extra: Partial<AgentView> = {}) =>
  ({ id: "a1", hostId: "h1", title: "Agent", status: "idle", pendingPermissions: permissions, archivedAt: null, ...extra }) as unknown as AgentView;

function approvalHarness(storage: ReturnType<typeof memoryStorage>, audit: unknown, respond: (requestId: string, attempt: number) => Promise<void>, options = {}) {
  const listeners = new Map<string, Array<(payload: any) => void>>();
  const agents: AgentView[] = [];
  const warnings: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  let attempts = 0;
  const manager = {
    on: (event: string, fn: (payload: any) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    agents: () => agents,
    api: () => ({
      agents: {
        ref: () => ({
          respondToPermission: (body: { requestId: string }) => {
            attempts += 1;
            return respond(body.requestId, attempts);
          },
        }),
      },
    }),
  };
  const boards = { get: () => ({ groups: [], assign: {} }) };
  const app = new AutoApprover(
    storage,
    manager as any,
    boards as any,
    (msg, detail) => warnings.push({ msg, extra: detail as Record<string, unknown> | undefined }),
    options,
    audit as AuditLog,
  );
  return { app, agents, warnings, attempts: () => attempts };
}

test("auto-approve audit records structured context without raw command/path and redacts rule prefixes", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [rule]);
  const audit = new AuditLog(storage);
  await audit.load();
  const h = approvalHarness(storage, audit, async () => {});
  h.agents.push(agent([request("p1", "/tmp/secret-path-token=pathsecret")]));
  await h.app.start();
  await wait(20);
  await audit.flush();
  const approved = audit.list().find((entry) => entry.action === "auto_approve.approved")!;
  assert.equal(approved.actor, "system");
  assert.deepEqual(approved.detail, { ruleId: "r1", hostId: "h1", agentId: "a1", agentTitle: "Agent", requestId: "p1", tool: "Read" });
  assert.equal(JSON.stringify(audit.list()).includes("pathsecret"), false, "raw path/summary is not stored in audit");

  const app = Fastify();
  try {
    await autoapproveRoutes(app, { autoApprover: h.app, audit, auth: { actorOf: () => "token" } } as never);
    const added = await app.inject({ method: "POST", url: "/api/auto-approve", payload: { scope: { type: "all" }, tool: "Bash", commandPrefix: "npm test" } });
    assert.equal(added.statusCode, 200);
    const addedEntry = audit.list().find((entry) => entry.action === "auto_approve.rule_added" && (entry.detail?.ruleId as string) !== "r1")!;
    assert.equal(addedEntry.detail?.hasCommandPrefix, true);
    assert.equal("commandPrefix" in (addedEntry.detail ?? {}), false, "rule prefix is not stored raw in audit");

    const id = added.json().id as string;
    const noop = await app.inject({ method: "PATCH", url: `/api/auto-approve/${id}`, payload: {} });
    assert.equal(noop.statusCode, 200);
    assert.equal(noop.json().changed, false);
    const same = await app.inject({ method: "PATCH", url: `/api/auto-approve/${id}`, payload: { enabled: true } });
    assert.equal(same.json().changed, false);
    assert.equal(audit.list().filter((entry) => entry.action === "auto_approve.rule_updated").length, 0, "no-op patches are not audited");
    const changed = await app.inject({ method: "PATCH", url: `/api/auto-approve/${id}`, payload: { enabled: false } });
    assert.equal(changed.json().changed, true);
    assert.equal(audit.list().filter((entry) => entry.action === "auto_approve.rule_updated").length, 1);
    const missing = await app.inject({ method: "DELETE", url: "/api/auto-approve/missing" });
    assert.equal(missing.json().ok, false);
    assert.equal(audit.list().filter((entry) => entry.action === "auto_approve.rule_removed").length, 0, "missing rule delete is not audited");
    const removed = await app.inject({ method: "DELETE", url: `/api/auto-approve/${id}` });
    assert.equal(removed.json().ok, true);
    assert.equal(audit.list().filter((entry) => entry.action === "auto_approve.rule_removed").length, 1);
  } finally {
    await app.close();
    await audit.flush();
  }
});

test("auto-approve audits only terminal failures once with request/agent context and no raw error", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [rule]);
  const audit = new AuditLog(storage);
  await audit.load();
  const h = approvalHarness(
    storage,
    audit,
    async () => {
      throw Object.assign(new Error("upstream failed for token=errsecret"), { statusCode: 503 });
    },
    { maxAttempts: 2, retryBaseMs: 1, retryMaxMs: 1 },
  );
  h.agents.push(agent([request("p-fail")]));
  await h.app.start();
  await wait(40);
  assert.equal(h.attempts(), 2, "transient failure retried");
  const failures = audit.list().filter((entry) => entry.action === "auto_approve.failed");
  assert.equal(failures.length, 1, "only the terminal failure is audited");
  assert.equal(failures[0].detail?.requestId, "p-fail");
  assert.equal(failures[0].detail?.agentTitle, "Agent");
  assert.equal(failures[0].detail?.attempt, 2);
  assert.equal(failures[0].detail?.permanent, false);
  assert.equal(JSON.stringify(failures[0]).includes("errsecret"), false, "raw error text is not stored");

  const timeoutStorage = memoryStorage();
  await timeoutStorage.set("autoApprove", [rule]);
  const timeoutAudit = new AuditLog(timeoutStorage);
  await timeoutAudit.load();
  const timeout = approvalHarness(timeoutStorage, timeoutAudit, () => new Promise<void>(() => {}), { requestTimeoutMs: 5 });
  timeout.agents.push(agent([request("p-timeout")]));
  await timeout.app.start();
  await wait(30);
  const timeoutFailures = timeoutAudit.list().filter((entry) => entry.action === "auto_approve.failed");
  assert.equal(timeoutFailures.length, 1);
  assert.equal(timeoutFailures[0].detail?.outcomeUnknown, true);
  assert.equal(timeoutFailures[0].detail?.permanent, true);
  await audit.flush();
  await timeoutAudit.flush();
});

test("a throwing audit implementation cannot break auto-approve log saving or retry flow", async () => {
  const storage = memoryStorage();
  await storage.set("autoApprove", [rule]);
  const throwingAudit = {
    record() {
      throw new Error("audit unavailable");
    },
  };
  let releases = 0;
  const h = approvalHarness(
    storage,
    throwingAudit,
    async (_requestId, attempt) => {
      if (attempt === 1) throw new Error("daemon temporarily offline");
      releases += 1;
    },
    { maxAttempts: 2, retryBaseMs: 5, retryMaxMs: 5 },
  );
  h.agents.push(agent([request("p-retry")]));
  await h.app.start();
  await wait(30);
  assert.equal(releases, 1, "retry still succeeded despite audit throwing");
  assert.deepEqual((await storage.get<Array<{ summary: string }>>("autoApproveLog"))?.map((entry) => entry.summary), ["/tmp/p-retry"]);
  assert.ok(h.warnings.some((w) => w.msg === "auto-approve audit failed"));
  assert.equal(h.warnings.some((w) => w.msg === "auto-approve failed unexpectedly"), false, "audit throw is isolated, not treated as approval failure");
});

test("controller permission responses are audited for both user decisions and auto-allow rules", async () => {
  const storage = memoryStorage();
  const audit = new AuditLog(storage);
  await audit.load();
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setFavorite("h", "w", true);
  await boards.setController("h:c");
  const permissionRequests: Array<{ agentId: string; requestId: string; behavior: string }> = [];
  const sent: string[] = [];
  const worker = (): AgentView =>
    ({
      hostId: "h",
      id: "w",
      title: "Worker",
      status: "idle",
      pendingPermissions: [{ id: "req-1", kind: "tool", name: "Bash" }],
      requiresAttention: false,
      attentionReason: null,
      lastError: null,
      preview: null,
      quota: null,
      archivedAt: null,
    }) as unknown as AgentView;
  const controllerAgent = { ...worker(), id: "c", title: "Controller", pendingPermissions: [] } as unknown as AgentView;
  let replyText = "";
  const manager: any = {
    on: () => {},
    agents: () => [worker(), controllerAgent],
    hosts: () => [{ id: "h", label: "Host" }],
    connection: (hostId: string) => ({
      send: async (_id: string, text: string) => void sent.push(text),
      api: {
        agents: {
          ref: (agentId: string) => ({
            respondToPermission: async (body: any) => {
              permissionRequests.push({ agentId, requestId: body.requestId, behavior: body.response.behavior });
            },
            timeline: {
              refetch: async () => ({
                entries: [
                  { timestamp: "1", item: { type: "user_message", text: "go" } },
                  { timestamp: "2", item: { type: "assistant_message", text: replyText } },
                ],
              }),
            },
          }),
        },
      },
      hostId,
    }),
  };
  const controller = new FavoritesController(manager, boards, () => {}, storage, undefined, audit);
  await controller.load();
  await controller.setConfig({ rules: [{ id: "allow-perm", op: "permission", agent: "h:w", from: "h:c" }] });
  replyText = '```hub\n{"op":"permission","agent":"w","allow":true}\n```';
  await controller.process("h:c");
  assert.deepEqual(permissionRequests, [{ agentId: "w", requestId: "req-1", behavior: "allow" }]);
  const ruleEntry = audit.list().find((entry) => entry.action === "permission.responded")!;
  assert.equal(ruleEntry.actor, "controller");
  assert.deepEqual(ruleEntry.detail, { hostId: "h", agentId: "w", requestId: "req-1", behavior: "allow", source: "controller-rule" });

  // User decision path with HTTP actor/IP metadata.
  await storage.set("controllerState", {
    pending: [{ id: "p-user", op: { op: "permission", agent: "w", allow: false }, summary: "Worker 권한 요청 거절", at: "2026-12-17T00:00:00.000Z", from: "h:c" }],
    log: [],
  });
  await controller.reload();
  const result = await controller.decide("p-user", true, { actor: "token", ip: "192.0.2.10" });
  assert.equal(result, "거절함");
  assert.deepEqual(permissionRequests.at(-1), { agentId: "w", requestId: "req-1", behavior: "deny" });
  const userEntry = audit.list().find((entry) => entry.action === "permission.responded" && entry.detail?.source === "user")!;
  assert.equal(userEntry.actor, "token");
  assert.equal(userEntry.ip, "192.0.2.10");
  assert.equal(userEntry.detail?.behavior, "deny");
  assert.ok(sent.length >= 1);
  await audit.flush();
});
