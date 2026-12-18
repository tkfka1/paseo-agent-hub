import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { MessageQueue, type QueueClient } from "../server/hostQueue.ts";
import { HeldStore } from "../server/stores.ts";
import type { AgentView } from "../server/views.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>;
const agent = (id: string, status = "idle", extra: Partial<AgentView> = {}) =>
  ({ id, hostId: "h1", status, pendingPermissions: [], queued: [], ...extra }) as unknown as AgentView;
const flush = () => new Promise((r) => setImmediate(r));
const deferred = <T = void,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};
type FakeItem = {
  id: string;
  text: string;
  seq: number;
  enqueuedAt: string;
  attachments?: unknown[];
  sender?: Any;
  providerSwitch?: Any;
};

function paseoQueueSetup(initial: AgentView[] = [agent("a1", "running")]) {
  const agents = new Map(initial.map((a) => [a.id, a]));
  const held = new HeldStore(() => {});
  held.load({});
  const paseoQueue: FakeItem[] = [];
  const listeners = new Set<() => void>();
  const sent: Array<{ agentId: string; text: string; options: Any }> = [];
  const sendAttempts: Array<{ agentId: string; text: string; options: Any }> = [];
  const withdrawAttempts: string[] = [];
  const switches: Array<{ agentId: string; options: Any }> = [];
  let withdrawHook: ((id: string, call: number) => void | Promise<void>) | null = null;
  let sendHook: ((agentId: string, text: string, options: Any, call: number) => void | Promise<void>) | null = null;
  let switchHook: ((agentId: string, options: Any, call: number) => void | Promise<void>) | null = null;
  let online = true;
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };
  const sendMessage = async (agentId: string, text: string, options: Any = {}) => {
    const call = sendAttempts.length;
    sendAttempts.push({ agentId, text, options });
    if (sendHook) await sendHook(agentId, text, options, call);
    const view = agents.get(agentId);
    const queued = !view || view.status === "running" || view.status === "initializing";
    if (queued) {
      const id = typeof options.messageId === "string" ? options.messageId : `s${sendAttempts.length}`;
      paseoQueue.push({
        id,
        text,
        seq: Math.max(0, ...paseoQueue.map((q) => q.seq)) + 1,
        enqueuedAt: "t",
        ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
        ...(options.sourceAgentId
          ? { sender: { kind: "agent_message", agentId: options.sourceAgentId, ...(options.sourceAgentServerId ? { serverId: options.sourceAgentServerId } : {}) } }
          : {}),
      });
      notify();
    }
    sent.push({ agentId, text, options });
    return { deliveryStatus: queued ? "queued" : "sent" };
  };
  const switchAgentProvider = async (agentId: string, options: Any) => {
    const call = switches.length;
    switches.push({ agentId, options });
    if (switchHook) await switchHook(agentId, options, call);
    const view = agents.get(agentId);
    const queued = !view || view.status === "running" || view.status === "initializing";
    if (queued) {
      const id = typeof options.messageId === "string" ? options.messageId : `sw${switches.length}`;
      paseoQueue.push({
        id,
        text: options.text,
        seq: Math.max(0, ...paseoQueue.map((q) => q.seq)) + 1,
        enqueuedAt: "t",
        sender: { kind: "user" },
        providerSwitch: {
          provider: options.provider,
          ...(options.model !== undefined ? { model: options.model } : {}),
          ...(options.modeId !== undefined ? { modeId: options.modeId } : {}),
          ...(options.thinkingOptionId !== undefined ? { thinkingOptionId: options.thinkingOptionId } : {}),
          ...(options.providerOptions !== undefined ? { providerOptions: options.providerOptions } : {}),
        },
        ...(Array.isArray(options.attachments) && options.attachments.length ? { attachments: options.attachments } : {}),
      });
      notify();
    }
    return { deliveryStatus: queued ? "queued" : "sent" };
  };
  const client: QueueClient = {
    sendAgentMessage: sendMessage,
    switchAgentProvider,
    agentQueue: () => ({
      getSnapshot: () => ({
        data: {
          items: paseoQueue.map((q) => ({
            id: q.id,
            text: q.text,
            seq: q.seq,
            enqueuedAt: q.enqueuedAt,
            ...(q.attachments ? { attachments: [...q.attachments] } : {}),
            ...(q.sender ? { sender: q.sender } : {}),
            ...(q.providerSwitch ? { providerSwitch: q.providerSwitch } : {}),
          })),
        },
      }),
      subscribe: (fn: () => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    }),
    withdrawAgentQueueItem: async (_agentId, id) => {
      const call = withdrawAttempts.length;
      withdrawAttempts.push(id);
      if (withdrawHook) await withdrawHook(id, call);
      const at = paseoQueue.findIndex((q) => q.id === id);
      if (at < 0) return { withdrawn: false, reason: "already_dispatching" };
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
    emit: () => {},
    send: sendMessage,
  });
  const seed = (...items: Array<{ id: string; text: string; attachments?: unknown[]; sender?: Any; providerSwitch?: Any }>) => {
    for (const item of items) {
      paseoQueue.push({
        id: item.id,
        text: item.text,
        seq: Math.max(0, ...paseoQueue.map((q) => q.seq)) + 1,
        enqueuedAt: "t",
        ...(item.attachments ? { attachments: item.attachments } : {}),
        ...(item.sender ? { sender: item.sender } : {}),
        ...(item.providerSwitch ? { providerSwitch: item.providerSwitch } : {}),
      });
    }
    notify();
  };
  return {
    q,
    agents,
    held,
    paseoQueue,
    listeners,
    sent,
    sendAttempts,
    withdrawAttempts,
    switches,
    seed,
    offline: () => (online = false),
    setWithdrawHook: (hook: typeof withdrawHook) => (withdrawHook = hook),
    setSendHook: (hook: typeof sendHook) => (sendHook = hook),
    setSwitchHook: (hook: typeof switchHook) => (switchHook = hook),
  };
}

const viewTexts = (agents: Map<string, AgentView>, id = "a1") => (agents.get(id)!.queued ?? []).map((q) => q.text);
const queueIds = (items: FakeItem[]) => items.map((q) => q.id);
const queueTexts = (items: FakeItem[]) => items.map((q) => q.text);

test("a failed withdraw while editing multiple items restores the original queue order (tail-first withdrawal)", async () => {
  const { q, agents, paseoQueue, sent, withdrawAttempts, seed, setWithdrawHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third" }, { id: "p4", text: "fourth" });
  setWithdrawHook((id) => {
    if (id === "p3") throw new Error("withdraw failed");
  });

  await assert.rejects(q.edit("a1", "p2", "second, edited"), /withdraw failed/);
  assert.deepEqual(withdrawAttempts, ["p4", "p3"], "tail-first stops at the failure");
  assert.deepEqual(sent.map((s) => s.text), ["fourth"], "rollback uses original text");
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3", "p4"], "final queue keeps exact order");
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second", "third", "fourth"]);
  assert.deepEqual(viewTexts(agents), ["first", "second", "third", "fourth"]);
  q.reset();
});

test("a target that already started dispatching rejects with 409 and restores the suffix behind it", async () => {
  const { q, paseoQueue, sent, seed } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third" });
  // Simulate p2 disappearing from Paseo right after our last snapshot (already dispatching).
  paseoQueue.splice(1, 1);

  await assert.rejects(q.edit("a1", "p2", "second, edited"), (error: Error & { statusCode?: number }) => {
    assert.equal(error.statusCode, 409);
    assert.match(error.message, /이미 전달되기 시작/);
    return true;
  });
  assert.deepEqual(sent.map((s) => s.text), ["third"], "the later message that was already withdrawn is restored");
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "third"]);
  q.reset();
});

test("a failed resend while editing restores the remaining withdrawn messages in order", async () => {
  const { q, paseoQueue, sent, withdrawAttempts, seed, setSendHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third" });
  let failed = false;
  setSendHook((_agent, text) => {
    if (text === "third" && !failed) {
      failed = true;
      throw new Error("daemon send failed");
    }
  });

  await assert.rejects(q.edit("a1", "p2", "second, edited"), /daemon send failed/);
  assert.deepEqual(withdrawAttempts, ["p3", "p2"]);
  assert.deepEqual(sent.map((s) => s.text), ["second, edited", "third"]);
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second, edited", "third"]);
  q.reset();
});

test("a rollback send failure moves unrecovered messages to held, preserves attachments, and surfaces an aggregate error", async () => {
  const attachments = [
    { type: "uploaded_file", id: "u1", fileName: "a.csv", mimeType: "text/csv", size: 3, path: "/h/u1/a.csv" },
    { type: "text", mimeType: "text/plain", text: "context" },
  ];
  const { q, agents, held, paseoQueue, sent, sendAttempts, seed, setSendHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second", attachments }, { id: "p3", text: "third", attachments: [attachments[0]] });
  setSendHook((_agent, text) => {
    if (text === "third") throw Object.assign(new Error("daemon unavailable"), { statusCode: 503, code: "send_failed" });
  });

  const captured: { error: (Error & { statusCode?: number; code?: string; rollbackFailures?: Any[]; cause?: unknown }) | null } = { error: null };
  await assert.rejects(q.edit("a1", "p2", "second, edited"), (error: Error) => {
    captured.error = error as typeof captured.error;
    return true;
  });
  const caught = captured.error;
  assert.ok(caught);
  assert.equal(caught.statusCode, 503);
  assert.equal(caught.code, "send_failed");
  assert.match(caught.message, /daemon unavailable/);
  assert.match(caught.message, /rollback failed for 1 message/);
  assert.match(caught.message, /moved to held/);
  assert.match(String((caught.cause as Error)?.message ?? ""), /daemon unavailable/);
  assert.equal(caught.rollbackFailures?.length, 1);
  assert.equal(caught.rollbackFailures?.[0].held, true);

  assert.deepEqual(sendAttempts.map((s) => s.text), ["second, edited", "third", "third"], "primary send plus one rollback attempt");
  assert.deepEqual(sent.map((s) => s.text), ["second, edited"]);
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second, edited"]);
  assert.deepEqual(paseoQueue[1].attachments, attachments, "edited item kept its attachments");
  const stored = held.list("h1", "a1");
  assert.equal(stored.length, 1);
  assert.equal(stored[0].text, "third", "fallback keeps the original text, not the failed edit");
  assert.deepEqual(stored[0].attachments, [attachments[0]]);
  assert.deepEqual(viewTexts(agents), ["first", "second, edited", "third"], "held fallback appears after queued messages");
  q.reset();
});

test("rollback failure with multiple remaining items preserves their exact order in held and the queued view", async () => {
  const attachments = [{ type: "uploaded_file", id: "u3", fileName: "c.csv", mimeType: "text/csv", size: 3, path: "/h/u3/c.csv" }];
  const { q, agents, held, paseoQueue, sent, seed, setSendHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third", attachments }, { id: "p4", text: "fourth" });
  setSendHook((_agent, text) => {
    if (text !== "first") throw new Error("daemon send failed");
  });

  await assert.rejects(q.edit("a1", "p2", "second, edited"), /daemon send failed.*rollback failed/);
  assert.deepEqual(queueIds(paseoQueue), ["p1"], "only the unwithdrawn prefix stays in Paseo's queue");
  const stored = held.list("h1", "a1");
  assert.deepEqual(stored.map((m) => m.text), ["second", "third", "fourth"], "prepend restores suffix in original order");
  assert.deepEqual(stored[1].attachments, attachments, "attachment metadata is preserved on the held fallback");
  assert.deepEqual(viewTexts(agents), ["first", "second", "third", "fourth"], "queued view keeps exact order");
  assert.deepEqual(sent, [], "all resend/rollback attempts failed");
  q.reset();
});

test("rollback failure during a failed withdraw keeps the unwithdrawn prefix in order and the suffix in held", async () => {
  const { q, agents, held, paseoQueue, seed, setWithdrawHook, setSendHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third" }, { id: "p4", text: "fourth" });
  setWithdrawHook((id) => {
    if (id === "p3") throw new Error("withdraw failed");
  });
  setSendHook((_agent, text) => {
    if (text === "fourth") throw new Error("restore failed");
  });

  await assert.rejects(q.edit("a1", "p2", "second, edited"), /withdraw failed.*rollback failed/);
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second", "third"]);
  assert.deepEqual(held.list("h1", "a1").map((m) => m.text), ["fourth"]);
  assert.deepEqual(viewTexts(agents), ["first", "second", "third", "fourth"]);
  q.reset();
});

test("editing Paseo-queued messages preserves attachments, messageId and order", async () => {
  const attachments = [{ type: "uploaded_file", id: "u1", fileName: "a.csv", mimeType: "text/csv", size: 3, path: "/h/u1/a.csv" }];
  const other = [{ type: "uploaded_file", id: "u2", fileName: "b.csv", mimeType: "text/csv", size: 4, path: "/h/u2/b.csv" }];
  const { q, paseoQueue, sent, seed } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second", attachments }, { id: "p3", text: "third", attachments: other });

  await q.edit("a1", "p2", "second, edited");
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second, edited", "third"]);
  assert.deepEqual(paseoQueue[1].attachments, attachments);
  assert.deepEqual(paseoQueue[2].attachments, other);
  assert.deepEqual(sent.map((s) => [s.text, s.options.messageId, s.options.attachments]), [
    ["second, edited", "p2", attachments],
    ["third", "p3", other],
  ]);
  q.reset();
});

test("concurrent edits and withdraws are serialized per agent without losing or duplicating messages", async () => {
  const { q, agents, paseoQueue, seed, setSendHook, setWithdrawHook } = paseoQueueSetup();
  q.watch("a1");
  seed({ id: "p1", text: "first" }, { id: "p2", text: "second" }, { id: "p3", text: "third" }, { id: "p4", text: "fourth" });
  setWithdrawHook(async () => {
    await new Promise((r) => setImmediate(r));
  });
  setSendHook(async () => {
    await new Promise((r) => setImmediate(r));
  });

  await Promise.all([q.edit("a1", "p2", "second, edited"), q.withdraw("a1", "p4"), q.edit("a1", "p1", "first, edited")]);
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first, edited", "second, edited", "third"]);
  assert.deepEqual(viewTexts(agents), ["first, edited", "second, edited", "third"]);
  q.reset();
});

test("a settle during an in-progress edit waits for the edit and does not hand over held messages early", async () => {
  const { q, agents, held, seed, sent, setSendHook } = paseoQueueSetup([agent("a1", "idle")]);
  q.watch("a1");
  seed({ id: "p1", text: "first" });
  held.add("h1", "a1", "held");
  const entered = deferred<void>();
  const gate = deferred<void>();
  setSendHook(async (_agent, text) => {
    if (text === "first, edited") {
      entered.resolve();
      await gate.promise;
    }
  });

  const editing = q.edit("a1", "p1", "first, edited");
  await entered.promise;
  q.settle(agents.get("a1")!);
  gate.resolve();
  await editing;
  await flush();
  await flush();
  assert.deepEqual(sent.map((s) => s.text), ["first, edited", "held"], "held handover starts only after the edit finishes");
  assert.deepEqual(held.list("h1", "a1"), []);
  q.reset();
});

test("a failed held handover stays held and is retried; repeated settles while in flight send once, even past 20s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const { q, agents, held, sendAttempts, setSendHook } = paseoQueueSetup([agent("a1", "idle")]);
  let next = deferred<void>();
  setSendHook(async () => {
    await next.promise;
  });
  held.add("h1", "a1", "held");
  q.settle(agents.get("a1")!);
  q.settle(agents.get("a1")!);
  t.mock.timers.tick(25_000);
  q.settle(agents.get("a1")!);
  assert.equal(sendAttempts.length, 1, "one real in-flight handover at a time, not a 20s timestamp guess");

  next.reject(new Error("connection lost"));
  await flush();
  assert.equal(held.list("h1", "a1").length, 1, "the message is still held after a failed handover");

  next = deferred<void>();
  q.settle(agents.get("a1")!);
  assert.equal(sendAttempts.length, 2, "retried after the failure");
  next.resolve();
  await flush();
  assert.deepEqual(held.list("h1", "a1"), [], "removed only after the handover succeeds");
  q.reset();
  mock.timers.reset();
});

test("reset clears in-flight handover state so a reconnect can retry, and a stale resolution does not remove the held message", async () => {
  const { q, agents, held, sendAttempts, setSendHook } = paseoQueueSetup([agent("a1", "idle")]);
  const gates = [deferred<void>(), deferred<void>()];
  setSendHook(async (_agent, _text, _options, call) => {
    await gates[call].promise;
  });
  held.add("h1", "a1", "held");
  q.settle(agents.get("a1")!);
  assert.equal(sendAttempts.length, 1);
  q.reset();
  q.settle(agents.get("a1")!);
  assert.equal(sendAttempts.length, 2, "reset dropped the stale in-flight marker");

  gates[0].resolve();
  await flush();
  assert.equal(held.list("h1", "a1").length, 1, "a stale send resolution from before reset does not remove held state");
  gates[1].resolve();
  await flush();
  assert.equal(held.list("h1", "a1").length, 0, "the current handover removes it");
  q.reset();
});

test("editing across a Paseo queue suffix preserves providerSwitch and agent-message sender semantics", async () => {
  const providerSwitch = { provider: "codex", model: "gpt-5", modeId: "plan", thinkingOptionId: "high", providerOptions: { approval: "never" } };
  const sender = { kind: "agent_message" as const, agentId: "parent-1", serverId: "srv-9", title: "Parent" };
  const { q, paseoQueue, sent, switches, seed } = paseoQueueSetup();
  q.watch("a1");
  seed(
    { id: "p1", text: "first", sender: { kind: "user" } },
    { id: "p2", text: "switch provider", sender: { kind: "user" }, providerSwitch },
    { id: "p3", text: "from parent", sender },
  );

  await q.edit("a1", "p1", "first, edited");
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first, edited", "switch provider", "from parent"]);
  assert.deepEqual(paseoQueue[1].providerSwitch, providerSwitch, "provider switch metadata survives the edit");
  assert.deepEqual(paseoQueue[2].sender, { kind: "agent_message", agentId: "parent-1", serverId: "srv-9" });
  assert.equal(switches.length, 1, "the provider-switch item was queued through switchAgentProvider");
  assert.deepEqual(switches[0], {
    agentId: "a1",
    options: { ...providerSwitch, text: "switch provider", messageId: "p2", activeTurnBehavior: "queue" },
  });
  assert.deepEqual(sent.map((s) => [s.text, s.options.messageId]), [
    ["first, edited", "p1"],
    ["from parent", "p3"],
  ]);
  assert.equal(sent[0].options.sourceAgentId, undefined);
  assert.equal(sent[1].options.sourceAgentId, "parent-1");
  assert.equal(sent[1].options.sourceAgentServerId, "srv-9");
  assert.equal(sent[1].options.activeTurnBehavior, "queue");
  q.reset();
});

test("editing across an unresendable queued item refuses before withdrawing anything with a clear 409 error", async () => {
  const { q, paseoQueue, sent, withdrawAttempts, seed } = paseoQueueSetup();
  q.watch("a1");
  seed(
    { id: "p1", text: "first", sender: { kind: "user" } },
    { id: "p2", text: "second", sender: { kind: "user" } },
    { id: "p3", text: "finished notice", sender: { kind: "agent_notification", agentId: "a2", event: "finished" } },
    { id: "p4", text: "PR updated", sender: { kind: "change_request_update", url: "https://example.test/pr/1" } },
  );

  await assert.rejects(q.edit("a1", "p2", "second, edited"), (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 409);
    assert.equal(error.code, "queue_edit_unsupported");
    assert.match(error.message, /에이전트 알림/);
    assert.match(error.message, /수정하지 않았습니다/);
    return true;
  });
  assert.deepEqual(withdrawAttempts, [], "nothing was withdrawn before the unsupported suffix was rejected");
  assert.deepEqual(sent, []);
  assert.deepEqual(queueIds(paseoQueue), ["p1", "p2", "p3", "p4"]);
  assert.deepEqual(queueTexts(paseoQueue), ["first", "second", "finished notice", "PR updated"]);
  q.reset();
});

test("rollback to held preserves sender and provider-switch metadata and replays them with the right APIs", async () => {
  const providerSwitch = { provider: "codex", model: "gpt-5" };
  const sender = { kind: "agent_message" as const, agentId: "parent-1" };
  const { q, agents, held, switches, sent, seed, setWithdrawHook, setSendHook, setSwitchHook } = paseoQueueSetup();
  q.watch("a1");
  seed(
    { id: "p1", text: "first", sender: { kind: "user" } },
    { id: "p2", text: "switch provider", sender: { kind: "user" }, providerSwitch },
    { id: "p3", text: "from parent", sender },
  );
  setWithdrawHook((id) => {
    if (id === "p1") throw new Error("withdraw failed");
  });
  setSwitchHook(() => {
    throw new Error("switch restore failed");
  });
  setSendHook((_agent, text) => {
    if (text === "from parent") throw new Error("send restore failed");
  });

  await assert.rejects(q.edit("a1", "p1", "first, edited"), /withdraw failed.*rollback failed/);
  const stored = held.list("h1", "a1");
  assert.deepEqual(stored.map((m) => m.text), ["switch provider", "from parent"]);
  assert.deepEqual(stored[0].providerSwitch, providerSwitch);
  assert.deepEqual(stored[0].messageId, "p2");
  assert.deepEqual(stored[1].sender, sender);
  assert.deepEqual(stored[1].messageId, "p3");

  // The held fallback is later handed over with the same semantics, not as a plain user message.
  q.reset();
  setSwitchHook(null);
  setSendHook(null);
  agents.set("a1", agent("a1", "idle"));
  q.settle(agents.get("a1")!);
  await flush();
  assert.deepEqual(switches.at(-1), {
    agentId: "a1",
    options: { ...providerSwitch, text: "switch provider", messageId: "p2", activeTurnBehavior: "queue" },
  });
  q.settle(agents.get("a1")!);
  await flush();
  assert.deepEqual(sent.at(-1), {
    agentId: "a1",
    text: "from parent",
    options: { activeTurnBehavior: "queue", messageId: "p3", sourceAgentId: "parent-1" },
  });
  assert.deepEqual(held.list("h1", "a1"), []);
  q.reset();
});
