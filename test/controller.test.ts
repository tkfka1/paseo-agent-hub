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
