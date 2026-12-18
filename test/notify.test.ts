import { test } from "node:test";
import assert from "node:assert/strict";
import { createECDH, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Notifier } from "../server/notify.ts";
import { memoryStorage } from "./helpers.ts";

class Recorder extends Notifier {
  sent: Array<{ title: string; tag: string }> = [];
  override async send(payload: { title: string; body: string; url: string; tag: string }): Promise<number> {
    this.sent.push({ title: payload.title, tag: payload.tag });
    return 1;
  }
}
const agent = (patch: object) => ({ hostId: "h", id: "a1", title: "작업", status: "idle", pendingPermissions: [], requiresAttention: false, ...patch });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("alerts once when an agent starts needing attention, not on the first snapshot", async () => {
  const manager: any = new EventEmitter();
  manager.agents = () => [agent({ requiresAttention: true, attentionReason: "finished" })];
  const n = new Recorder(memoryStorage(), () => "host", () => {});
  await n.start(manager);

  manager.emit("agent", agent({ status: "running" }));
  manager.emit("agent", agent({ pendingPermissions: [{}], requiresAttention: true, attentionReason: "permission" }));
  await wait(3300);
  assert.deepEqual(n.sent, [{ title: "권한 요청 · 작업", tag: "h:a1" }]);

  manager.emit("agent", agent({ pendingPermissions: [{}], requiresAttention: true, attentionReason: "permission" }));
  await wait(3300);
  assert.equal(n.sent.length, 1, "same state does not repeat");
});

test("a state that clears within the debounce sends nothing", async () => {
  const manager: any = new EventEmitter();
  manager.agents = () => [agent({})];
  const n = new Recorder(memoryStorage(), () => "host", () => {});
  await n.start(manager);
  manager.emit("agent", agent({ status: "error" }));
  manager.emit("agent", agent({ status: "running" }));
  await wait(3300);
  assert.deepEqual(n.sent, []);
});

test("alert send timer failures are logged without unhandled rejection", async (t) => {
  const manager: any = new EventEmitter();
  manager.agents = () => [agent({})];
  const logs: string[] = [];
  class FailingNotifier extends Notifier {
    override async send(): Promise<number> {
      throw new Error("push send failed hard");
    }
  }
  const n = new FailingNotifier(memoryStorage(), () => "host", (msg) => void logs.push(msg));
  await n.start(manager);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => void unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    manager.emit("agent", agent({ status: "error" }));
    t.mock.timers.tick(3000);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.ok(logs.some((line) => /alert send failed/.test(line)));
});

test("a question is announced as 질문 with what it asks", async () => {
  const { questionText } = await import("../server/views.ts");
  assert.equal(questionText({ kind: "question", input: { questions: [{ question: "어느 환경?" }, { question: "채널?" }] } }), "어느 환경? 외 1개");
  assert.equal(questionText({ kind: "tool", name: "Bash" }), null);
});

function pushSubscription(endpoint: string) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

test("Notifier stop waits for in-flight send cleanup and writes nothing after stop", async () => {
  const inner = memoryStorage();
  const writes: string[] = [];
  const storage: any = {
    kind: "memory",
    get: inner.get.bind(inner),
    delete: inner.delete.bind(inner),
    close: inner.close.bind(inner),
    set: async (key: string, value: unknown) => {
      writes.push(key);
      await inner.set(key, value);
    },
  };
  const notifier = new Notifier(storage, (id) => id, () => {});
  const gone = pushSubscription("https://gone.example/push");
  await inner.set("push", [{ ...gone, createdAt: "2026-01-01T00:00:00Z" }]);
  await notifier.reload();

  const original = https.request;
  let releaseResponse!: () => void;
  let responseStarted!: () => void;
  const started = new Promise<void>((resolve) => (responseStarted = resolve));
  const gate = new Promise<void>((resolve) => (releaseResponse = resolve));
  (https as any).request = (_options: any, callback: (response: any) => void) => {
    const request = new EventEmitter() as any;
    request.write = () => {};
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter() as any;
      response.statusCode = 410;
      response.headers = {};
      void gate.then(() => {
        callback(response);
        response.emit("end");
      });
      responseStarted();
    };
    return request;
  };
  try {
    const sending = notifier.send({ title: "t", body: "b", url: "./#/", tag: "x" });
    await started;
    writes.length = 0;
    let stopped = false;
    const stopping = notifier.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, false, "stop waits for the in-flight push send");
    releaseResponse();
    await Promise.all([sending, stopping]);
    assert.equal(stopped, true);
    assert.deepEqual(writes, ["push"], "gone-subscription cleanup finishes before stop resolves");
    assert.equal(notifier.has(gone.endpoint), false);
    assert.deepEqual(await inner.get("push"), []);

    writes.length = 0;
    assert.equal(await notifier.send({ title: "t", body: "b", url: "./#/", tag: "x" }), 0);
    assert.deepEqual(writes, [], "send after stop does no work or writes");
  } finally {
    (https as any).request = original;
  }
});

