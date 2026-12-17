import { test } from "node:test";
import assert from "node:assert/strict";
import { MessageQueue, type QueueClient } from "../server/hostQueue.ts";
import { HeldStore } from "../server/stores.ts";
import type { AgentView } from "../server/views.ts";

const agent = (id: string, status = "idle", extra: Partial<AgentView> = {}) =>
  ({ id, hostId: "h1", status, pendingPermissions: [], queued: [], ...extra }) as unknown as AgentView;
const flush = () => new Promise((r) => setImmediate(r));
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

function paseoQueueSetup(initial: AgentView[] = [agent("a1", "running")]) {
  const agents = new Map(initial.map((a) => [a.id, a]));
  const held = new HeldStore(() => {});
  held.load({});
  const paseoQueue: Array<{ id: string; text: string; seq: number; enqueuedAt: string }> = [];
  const listeners: Array<() => void> = [];
  const sent: Array<{ text: string; options: Record<string, unknown> }> = [];
  const withdrawn: string[] = [];
  let failWithdraw: string | null = null;
  let failSendText: string | null = null;
  const client: QueueClient = {
    sendAgentMessage: async (_agentId, text, options = {}) => {
      if (failSendText === text) {
        failSendText = null;
        throw new Error("daemon send failed");
      }
      sent.push({ text, options });
    },
    agentQueue: () => ({ getSnapshot: () => ({ data: { items: [...paseoQueue] } }), subscribe: (fn: () => void) => (listeners.push(fn), () => listeners.splice(listeners.indexOf(fn), 1)) }),
    withdrawAgentQueueItem: async (_agentId, id) => {
      if (failWithdraw === id) {
        failWithdraw = null;
        throw new Error("withdraw failed");
      }
      const at = paseoQueue.findIndex((q) => q.id === id);
      if (at < 0) return { withdrawn: false };
      withdrawn.push(id);
      paseoQueue.splice(at, 1);
      return { withdrawn: true };
    },
    promoteAgentQueueItem: async () => ({ promoted: true }),
  };
  const q = new MessageQueue("h1", {
    client: () => client,
    agents,
    held,
    emit: () => {},
    send: async (_agentId, text, options) => {
      if (failSendText === text) {
        failSendText = null;
        throw new Error("daemon send failed");
      }
      sent.push({ text, options });
    },
  });
  return { q, agents, sent, withdrawn, paseoQueue, listeners, setFailWithdraw: (id: string) => (failWithdraw = id), setFailSendText: (text: string) => (failSendText = text) };
}

test("a failed withdraw while editing puts the already-withdrawn message back with its original text", async () => {
  const { q, paseoQueue, listeners, sent, withdrawn, setFailWithdraw } = paseoQueueSetup();
  q.watch("a1");
  paseoQueue.push({ id: "p1", text: "first", seq: 1, enqueuedAt: "t" }, { id: "p2", text: "second", seq: 2, enqueuedAt: "t" }, { id: "p3", text: "third", seq: 3, enqueuedAt: "t" });
  listeners.forEach((fn) => fn());
  setFailWithdraw("p2");

  await assert.rejects(q.edit("a1", "p1", "first, edited"), /withdraw failed/);
  assert.deepEqual(withdrawn, ["p1"]);
  assert.deepEqual(sent.map((s) => s.text), ["first"], "rollback uses the original text, not the failed edit");
  assert.deepEqual(paseoQueue.map((m) => m.id), ["p2", "p3"], "later messages were never withdrawn");
  q.reset();
});

test("a failed resend while editing puts the remaining withdrawn messages back", async () => {
  const { q, paseoQueue, listeners, sent, setFailSendText } = paseoQueueSetup();
  q.watch("a1");
  paseoQueue.push({ id: "p1", text: "first", seq: 1, enqueuedAt: "t" }, { id: "p2", text: "second", seq: 2, enqueuedAt: "t" }, { id: "p3", text: "third", seq: 3, enqueuedAt: "t" });
  listeners.forEach((fn) => fn());
  setFailSendText("third");

  await assert.rejects(q.edit("a1", "p2", "second, edited"), /daemon send failed/);
  assert.deepEqual(sent.map((s) => s.text), ["second, edited", "third"], "the edited message went out, then the untouched third is restored");
  q.reset();
});

test("a failed held-message handover stays held and is retried; repeated settles while in flight send once", async () => {
  const agents = new Map([["a1", agent("a1", "idle")]]);
  const held = new HeldStore(() => {});
  held.load({});
  const calls: Array<{ text: string; options: Record<string, unknown> }> = [];
  let next = deferred<void>();
  const client: QueueClient = {
    sendAgentMessage: async (_agentId, text, options = {}) => {
      calls.push({ text, options });
      await next.promise;
    },
    agentQueue: () => ({ getSnapshot: () => ({ data: { items: [] } }), subscribe: () => () => {} }),
    withdrawAgentQueueItem: async () => ({ withdrawn: true }),
    promoteAgentQueueItem: async () => ({ promoted: true }),
  };
  const q = new MessageQueue("h1", { client: () => client, agents, held, emit: () => {}, send: async () => {} });
  held.add("h1", "a1", "held");
  q.settle(agents.get("a1")!);
  q.settle(agents.get("a1")!);
  q.settle(agents.get("a1")!);
  assert.equal(calls.length, 1, "one handover in flight at a time");

  next.reject(new Error("connection lost"));
  await flush();
  assert.equal(held.list("h1", "a1").length, 1, "the message is still held after a failed handover");

  next = deferred<void>();
  q.settle(agents.get("a1")!);
  assert.equal(calls.length, 2, "retried after the failure");
  next.resolve();
  await flush();
  assert.deepEqual(held.list("h1", "a1"), [], "removed only after the handover succeeds");
  q.reset();
});
