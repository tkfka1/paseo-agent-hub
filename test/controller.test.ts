import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOps } from "../server/controller.ts";

test("hub blocks: one JSON op per line, arrays too, bad lines reported", () => {
  const reply = [
    "확인해 볼게요.",
    "```hub",
    '{"op":"status"}',
    '{"op":"send","agent":2,"text":"테스트 돌려줘","mode":"queue"}',
    "not json",
    "```",
    "```hub",
    '[{"op":"read","agent":"#1","limit":5},{"op":"nope"}]',
    "```",
  ].join("\n");
  const { ops, errors } = parseOps(reply);
  assert.deepEqual(ops.map((o) => o.op), ["status", "send", "read"]);
  assert.equal(errors.length, 2);
  assert.deepEqual(parseOps("hub 블록 없음 ```js\nx\n```"), { ops: [], errors: [] });
});

test("auto-allow rules match by op, agent and controller; templates fill", async () => {
  const { ruleAllows, fillTemplate } = await import("../server/controller.ts");
  const rules = [
    { id: "1", op: "send" as const, agent: "h:a", from: "*" },
    { id: "2", op: "*" as const, agent: "*", from: "h:c2" },
  ];
  assert.equal(ruleAllows(rules, "send", "h:a", "h:c1")?.id, "1");
  assert.equal(ruleAllows(rules, "stop", "h:a", "h:c1"), undefined);
  assert.equal(ruleAllows(rules, "permission", "h:b", "h:c2")?.id, "2");
  assert.equal(ruleAllows([], "send", "h:a", "h:c1"), undefined);
  assert.equal(fillTemplate("{title}의 결과:\n{reply}\n다음 단계 진행", { reply: "완료", title: "빌드" }), "빌드의 결과:\n완료\n다음 단계 진행");
});

test("controller requests, log and settings survive a restart", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage = { kind: "memory", get: async (k: string) => mem.get(k) as any, set: async (k: string, v: unknown) => void mem.set(k, v), close: async () => {} };
  const manager = { on() {}, agents: () => [], hosts: () => [] } as any;
  const boards = new BoardStore(storage as any);
  await boards.load();
  const c = new FavoritesController(manager, boards, () => {}, storage as any);
  await c.load();
  assert.equal(c.getConfig().notify, true);
  await c.setConfig({ notify: false, rules: [{ id: "r", op: "send", agent: "*", from: "*" }] });
  mem.set("controllerState", { pending: [{ id: "p1", op: { op: "stop", agent: 1 }, summary: "멈추기", at: new Date().toISOString(), from: "h:c" }], log: [] });
  const again = new FavoritesController(manager, boards, () => {}, storage as any);
  await again.load();
  assert.equal(again.state().pending[0].id, "p1");
  assert.equal(again.getConfig().notify, false);
  assert.equal(again.getConfig().rules.length, 1);
  // 취소 is logged and saved.
  await again.decide("p1", false);
  assert.equal((mem.get("controllerState") as any).log[0].result, "사용자가 취소함");
  assert.equal((mem.get("controllerState") as any).pending.length, 0);
});

test("alerts to controllers: master switch and each kind", async () => {
  const { FavoritesController } = await import("../server/controller.ts");
  const { BoardStore } = await import("../server/boards.ts");
  const mem = new Map<string, unknown>();
  const storage: any = { get: async (k: string) => mem.get(k), set: async (k: string, v: unknown) => void mem.set(k, v) };
  let onAgent: (v: any) => void = () => {};
  const sent: string[] = [];
  const view = (patch: any) => ({ hostId: "h", id: "w", title: "일꾼", status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null, lastError: null, preview: null, archivedAt: null, ...patch });
  const manager: any = {
    on: (ev: string, fn: any) => ev === "agent" && (onAgent = fn),
    agents: () => [view({})],
    hosts: () => [],
    connection: () => ({ send: async (_id: string, text: string) => void sent.push(text), api: { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries: [{ item: { type: "assistant_message", text: "완료" } }] }) } }) } } }),
  };
  const boards = new BoardStore(storage);
  await boards.load();
  await boards.setController("h:c");
  await boards.setFavorite("h", "w", true);
  const c = new FavoritesController(manager, boards, () => {}, storage);
  await c.load();
  c.start();
  const run = async (patch: any) => {
    onAgent(view({ status: "running" }));
    onAgent(view(patch));
    await new Promise((r) => setTimeout(r, 5300));
  };
  await c.setConfig({ notifyKinds: { finished: false, error: true, permission: true } });
  await run({});
  assert.equal(sent.length, 0, "작업 끝남 off");
  await run({ status: "error", lastError: "boom" });
  assert.match(sent.at(-1) ?? "", /오류로 멈춤: boom/);
  await c.setConfig({ notify: false });
  await run({ status: "error", lastError: "again" });
  assert.equal(sent.length, 1, "master switch off");
});
