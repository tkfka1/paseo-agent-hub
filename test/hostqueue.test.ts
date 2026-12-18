import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { MessageQueue, type QueueClient } from "../server/hostQueue.ts";
import { HeldStore } from "../server/stores.ts";
import type { AgentView } from "../server/views.ts";

const agent = (id: string, status = "idle", extra: Partial<AgentView> = {}) => ({ id, status, pendingPermissions: [], queued: [], ...extra }) as unknown as AgentView;

/** A queue wired to a stand-in daemon: records what it was asked, lets the test change Paseo's own queue. */
function setup(initial: AgentView[] = [agent("a1")]) {
  const agents = new Map(initial.map((a) => [a.id, a]));
  const held = new HeldStore(() => {});
  held.load({});
  const events: Array<{ event: string; payload: AgentView }> = [];
  const sent: Array<{ agentId: string; text: string; options: Record<string, unknown> }> = [];
  const paseoQueue: Array<{ id: string; text: string; seq: number; enqueuedAt: string; attachments?: unknown[] }> = [];
  const listeners = new Set<() => void>();
  const withdrawn: string[] = [];
  let online = true;
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  const sendMessage = async (agentId: string, text: string, options: Record<string, any> = {}) => {
    const view = agents.get(agentId);
    const queued = !view || view.status === "running" || view.status === "initializing";
    if (queued) {
      const id = typeof options.messageId === "string" ? options.messageId : `s${paseoQueue.length + 1}`;
      paseoQueue.push({
        id,
        text,
        seq: Math.max(0, ...paseoQueue.map((q) => q.seq)) + 1,
        enqueuedAt: "t",
        ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
      });
      notify();
    }
    sent.push({ agentId, text, options });
    return { deliveryStatus: queued ? "queued" : "sent" };
  };
  const client: QueueClient = {
    sendAgentMessage: sendMessage,
    switchAgentProvider: async () => ({ deliveryStatus: "queued" }),
    agentQueue: () => ({
      getSnapshot: () => ({ data: { items: [...paseoQueue] } }),
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    }),
    withdrawAgentQueueItem: async (_a, id) => {
      const at = paseoQueue.findIndex((q) => q.id === id);
      if (at < 0) return { withdrawn: false };
      withdrawn.push(id);
      paseoQueue.splice(at, 1);
      notify();
      return { withdrawn: true };
    },
    promoteAgentQueueItem: async () => ({ promoted: true }),
  };
  const q = new MessageQueue("h1", {
    client: () => (online ? client : null),
    agents,
    held,
    emit: (event, payload) => events.push({ event, payload: payload as AgentView }),
    send: sendMessage,
  });
  return { q, agents, held, events, sent, paseoQueue, listeners, withdrawn, offline: () => (online = false) };
}
const flush = () => new Promise((r) => setImmediate(r));

test("a held message shows on the agent's view, and goes to Paseo only when the agent is idle", async () => {
  const { q, agents, events, sent } = setup([agent("a1", "running")]);
  q.hold("a1", "second", undefined);
  assert.deepEqual(agents.get("a1")!.queued!.map((m) => [m.text, m.hub]), [["second", true]]);
  assert.equal(events.at(-1)!.event, "agent");
  q.settle(agents.get("a1")!); // still running: nothing is sent
  assert.equal(sent.length, 0);
  agents.set("a1", agent("a1", "idle"));
  q.settle(agents.get("a1")!);
  await flush();
  assert.deepEqual(sent.map((s) => [s.text, s.options.activeTurnBehavior]), [["second", "queue"]]);
  assert.deepEqual(agents.get("a1")!.queued, [], "gone from the view once handed over");
  q.settle(agents.get("a1")!);
  await flush();
  assert.equal(sent.length, 1, "nothing left to send");
  q.reset();
});

test("a held message waits for permissions and for Paseo's own queue to empty, and is not sent twice at once", async () => {
  const { q, agents, held, sent } = setup([agent("a1", "idle", { pendingPermissions: [{}] as never })]);
  held.add("h1", "a1", "one");
  held.add("h1", "a1", "two");
  q.settle(agents.get("a1")!);
  await flush();
  assert.equal(sent.length, 0, "an agent waiting on a permission is not idle for this");
  agents.set("a1", agent("a1", "idle"));
  q.settle(agents.get("a1")!);
  q.settle(agents.get("a1")!);
  await flush();
  assert.deepEqual(sent.map((s) => s.text), ["one"], "one at a time, and not again before the 20 s guard");
  q.reset();
});

test("files and pictures of a held message go with it", async () => {
  const { q, agents, sent } = setup();
  const file = { type: "uploaded_file" as const, id: "u1", fileName: "a.csv", mimeType: "text/csv", size: 3, path: "/x/a.csv" };
  q.hold("a1", "see the file", { files: [file], messageId: "m1" });
  assert.equal(agents.get("a1")!.queued![0].files, 1, "browsers are told how many, not what");
  q.resumeHeld();
  await flush();
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "queue", messageId: "m1", attachments: [file] });
  q.reset();
});

test("Paseo's queue is followed while the agent is busy and shown before the held ones", () => {
  const { q, agents, held, paseoQueue, listeners } = setup([agent("a1", "running")]);
  held.add("h1", "a1", "held one");
  q.watch("a1");
  paseoQueue.push({ id: "p1", text: "paseo one", seq: 1, enqueuedAt: "2026-01-01T00:00:00Z" });
  listeners.forEach((fn) => fn());
  assert.deepEqual(agents.get("a1")!.queued!.map((m) => m.text), ["paseo one", "held one"]);
  q.watch("a1");
  assert.equal(listeners.size, 1, "watching twice is one subscription");
  q.reset();
  assert.equal(listeners.size, 0, "reset stops following");
});

test("it stops following an idle agent's queue after 30 seconds, not before", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { q, agents, listeners } = setup([agent("a1", "running")]);
  q.watch("a1");
  agents.set("a1", agent("a1", "idle"));
  q.settle(agents.get("a1")!);
  t.mock.timers.tick(29_000);
  assert.equal(listeners.size, 1);
  t.mock.timers.tick(2_000);
  assert.equal(listeners.size, 0);
  mock.timers.reset();
});

test("withdrawing, promoting and editing a held message never touches Paseo's queue", async () => {
  const { q, held, sent, withdrawn } = setup();
  held.add("h1", "a1", "one");
  held.add("h1", "a1", "two");
  const [one, two] = held.list("h1", "a1");
  await q.edit("a1", one.id, "one, edited");
  assert.deepEqual(held.list("h1", "a1").map((m) => m.text), ["one, edited", "two"]);
  assert.equal(await q.withdraw("a1", two.id), true);
  assert.equal(await q.promote("a1", one.id, "steer"), true);
  assert.deepEqual(sent.map((s) => [s.text, s.options.activeTurnBehavior]), [["one, edited", "steer"]]);
  assert.deepEqual(held.list("h1", "a1"), []);
  assert.deepEqual(withdrawn, []);
});

test("editing one of Paseo's own queued messages takes it and the ones behind it back and queues them again in order", async () => {
  const { q, agents, paseoQueue, listeners, sent, withdrawn } = setup([agent("a1", "running")]);
  q.watch("a1");
  paseoQueue.push({ id: "p1", text: "first", seq: 1, enqueuedAt: "t" }, { id: "p2", text: "second", seq: 2, enqueuedAt: "t" }, { id: "p3", text: "third", seq: 3, enqueuedAt: "t" });
  listeners.forEach((fn) => fn());
  assert.equal(agents.get("a1")!.queued!.length, 3);
  await q.edit("a1", "p2", "second, edited");
  assert.deepEqual(withdrawn, ["p3", "p2"], "withdraws the suffix tail-first so rollback can preserve order");
  assert.deepEqual(sent.map((s) => s.text), ["second, edited", "third"]);
  assert.deepEqual(paseoQueue.map((m) => [m.id, m.text]), [["p1", "first"], ["p2", "second, edited"], ["p3", "third"]], "final queue keeps order and content");
  assert.deepEqual(agents.get("a1")!.queued!.map((m) => m.text), ["first", "second, edited", "third"]);
  await assert.rejects(q.edit("a1", "gone", "x"), /이미 전달되었거나/);
  q.reset();
});

test("without a connection, queue actions say so", async () => {
  const { q, offline } = setup();
  offline();
  await assert.rejects(q.withdraw("a1", "x"), /not connected/i);
  await assert.rejects(q.promote("a1", "x", "steer"), /not connected/i);
  q.watch("a1");
});
