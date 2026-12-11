import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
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

test("a question is announced as 질문 with what it asks", async () => {
  const { questionText } = await import("../server/views.ts");
  assert.equal(questionText({ kind: "question", input: { questions: [{ question: "어느 환경?" }, { question: "채널?" }] } }), "어느 환경? 외 1개");
  assert.equal(questionText({ kind: "tool", name: "Bash" }), null);
});
