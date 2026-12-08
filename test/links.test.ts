import { test } from "node:test";
import assert from "node:assert/strict";
import { trimUrl } from "../web/components/Markdown.tsx";

test("bare URLs drop trailing punctuation and unmatched parentheses, keep balanced ones", () => {
  assert.equal(trimUrl("https://example.com/a."), "https://example.com/a");
  assert.equal(trimUrl("https://example.com/a),"), "https://example.com/a");
  assert.equal(trimUrl("https://en.wikipedia.org/wiki/Foo_(bar)"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(trimUrl("https://example.com/?q=1&x=2"), "https://example.com/?q=1&x=2");
});

test("timelines: long reasoning and tool output are clipped in the list, the full tool call is kept", async () => {
  const { slimEntries, fullToolCall, clipText, CLIP_AT } = await import("../server/timeline.ts");
  const big = "a".repeat(5000) + "MIDDLE" + "z".repeat(50_000);
  const entries = [
    { seqStart: 1, item: { type: "reasoning", text: big } },
    { seqStart: 2, item: { type: "tool_call", callId: "c1", name: "shell", status: "completed", detail: { type: "shell", command: "ls", output: big } } },
    { seqStart: 3, item: { type: "assistant_message", text: big } },
    { seqStart: 4, item: { type: "tool_call", callId: "c2", detail: { type: "shell", command: "pwd", output: "/tmp" } } },
  ];
  const slim = slimEntries("h", "a", entries) as any[];
  assert.ok(slim[0].item.text.length < CLIP_AT + 100 && slim[0].item.clipped.text === big.length);
  assert.ok(slim[1].item.detail.output.length < CLIP_AT + 100 && slim[1].item.detail.command === "ls");
  assert.equal(slim[1].item.clipped.output, big.length);
  assert.equal(slim[2].item.text, big, "replies are never clipped");
  assert.equal(slim[3].item, entries[3].item, "short tool calls stay as they are");
  assert.equal(fullToolCall("h", "a", "c1")?.detail.output, big);
  assert.ok(clipText(big).startsWith("aaa") && clipText(big).endsWith("zzz") && clipText(big).includes("자 생략"));
});
