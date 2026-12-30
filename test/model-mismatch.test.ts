import assert from "node:assert/strict";
import test from "node:test";
import { modelMismatch } from "../shared/modelMismatch.js";
import { toAgentView } from "../server/views.js";

test("same model under a different spelling is not a mismatch", () => {
  assert.equal(modelMismatch("claude-opus-5", "claude-opus-5-20261201"), false);
  assert.equal(modelMismatch("GPT-6.3-astra", "gpt-6.3-astra"), false);
  assert.equal(modelMismatch("kiro/claude-haiku-5.5", "claude-haiku-5.5"), false);
});

test("a different model is a mismatch", () => {
  assert.equal(modelMismatch("claude-sonnet-5.6", "claude-sonnet-5.5"), true);
  assert.equal(modelMismatch("gpt-6.3-astra", "gpt-6.3-luna"), true);
});

test("unknown or generic names never warn", () => {
  assert.equal(modelMismatch(null, "x"), false);
  assert.equal(modelMismatch("x", undefined), false);
  assert.equal(modelMismatch("auto", "claude-opus-5"), false);
  assert.equal(modelMismatch("claude-opus-5", "default"), false);
});

test("the agent view carries the model the session reports", () => {
  const base = { id: "a", provider: "kiro", model: "claude-sonnet-5.6", status: "idle", cwd: "/x", createdAt: "t", updatedAt: "t" };
  assert.equal(toAgentView("h", { ...base, runtimeInfo: { model: "claude-sonnet-5.5" } }).runtimeModel, "claude-sonnet-5.5");
  assert.equal(toAgentView("h", base).runtimeModel, null);
});
