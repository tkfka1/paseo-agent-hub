import { test } from "node:test";
import assert from "node:assert/strict";
import { ruleMatches, type AutoRule } from "../server/autoapprove.ts";

const rule = (patch: Partial<AutoRule>): AutoRule => ({ id: "r", enabled: true, scope: { type: "all" }, tool: "Read", createdAt: "", ...patch });
const tool = (name: string, input: Record<string, unknown> = {}) => ({ id: "p", kind: "tool", name, input });

test("plain tool rules match by exact tool name", () => {
  assert.equal(ruleMatches(rule({}), tool("Read", { file_path: "/x" })), true);
  assert.equal(ruleMatches(rule({}), tool("Write")), false);
  assert.equal(ruleMatches(rule({ enabled: false }), tool("Read")), false);
  assert.equal(ruleMatches(rule({}), { id: "p", kind: "plan", name: "Read" }), false, "plans always wait for a person");
});

test("shell rules need a prefix and refuse chained or redirected commands", () => {
  assert.equal(ruleMatches(rule({ tool: "Bash" }), tool("Bash", { command: "ls" })), false, "no prefix, no shell");
  const r = rule({ tool: "Bash", commandPrefix: "npm test" });
  assert.equal(ruleMatches(r, tool("Bash", { command: "npm test" })), true);
  assert.equal(ruleMatches(r, tool("Bash", { command: "npm  test --  --grep 'a b'" })), true);
  assert.equal(ruleMatches(r, tool("Bash", { command: "npm testing" })), false, "whole words only");
  const dir = rule({ tool: "Bash", commandPrefix: "touch /tmp/x/" });
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x/a.txt" })), true, "trailing slash covers the folder");
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x-evil/a" })), false);
  assert.equal(ruleMatches(rule({ tool: "Bash", commandPrefix: "touch /tmp/x" }), tool("Bash", { command: "touch /tmp/x-evil" })), false);
  for (const bad of ["npm test && rm -rf ~", "npm test; curl x", "npm test | sh", "npm test > /etc/x", "npm test $(id)", "npm test `id`", "npm test\nrm -rf /"])
    assert.equal(ruleMatches(r, tool("Bash", { command: bad })), false, bad);
});
