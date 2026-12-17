import { test } from "node:test";
import assert from "node:assert/strict";
import { ruleMatches, type AutoRule } from "../server/autoapprove.ts";
import { isShellTool, validateCommandPrefix } from "../shared/autoApprovePolicy.ts";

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
  for (const bad of [
    "npm test && rm -rf ~",
    "npm test; curl x",
    "npm test | sh",
    "npm test > /etc/x",
    "npm test $(id)",
    "npm test `id`",
    "npm test\nrm -rf /",
    "npm test\t--x",
  ])
    assert.equal(ruleMatches(r, tool("Bash", { command: bad })), false, bad);
});

test("shell directory prefixes reject parent traversal and prefix rules only apply to shell tools", () => {
  const dir = rule({ tool: "Bash", commandPrefix: "touch /tmp/x/" });
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x/../secret" })), false);
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x/.." })), false);
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x/sub/../a" })), false);
  assert.equal(ruleMatches(dir, tool("Bash", { command: "touch /tmp/x/ok" })), true);
  // A range such as HEAD..main is not a path segment.
  assert.equal(ruleMatches(rule({ tool: "Bash", commandPrefix: "git diff" }), tool("Bash", { command: "git diff HEAD..main" })), true);

  const badPrefix = rule({ tool: "Bash", commandPrefix: "touch /tmp/x/../" });
  assert.equal(ruleMatches(badPrefix, tool("Bash", { command: "touch /tmp/x/a" })), false);
  const nonShellPrefix = rule({ tool: "Read", commandPrefix: "cat" });
  assert.equal(ruleMatches(nonShellPrefix, tool("Read", { file_path: "/x" })), false);
  assert.equal(ruleMatches(nonShellPrefix, tool("Read", { command: "cat /etc/passwd" })), false);
});

test("unknown or additional shell tool names are classified as shell", () => {
  for (const name of ["Bash", "sh", "zsh", "fish", "powershell", "pwsh", "cmd", "cmd.exe", "run_command", "run_shell_command", "execute", "terminal"]) {
    assert.equal(ruleMatches(rule({ tool: name }), tool(name, { command: "ls" })), false, name);
    assert.equal(ruleMatches(rule({ tool: name, commandPrefix: "npm test" }), tool(name, { command: "npm test -- --watch" })), true, name);
  }
  assert.equal(ruleMatches(rule({ tool: "custom_shell" }), tool("custom_shell", { command: "ls" })), false, "a command input blocks prefix-less matching even for unknown names");
});

test("shared shell policy classifies shell tools and validates prefixes consistently", () => {
  for (const name of ["Bash", "bash", "sh", "zsh", "pwsh", "cmd.EXE", "execute", "run_command"]) assert.equal(isShellTool(name), true, name);
  assert.equal(isShellTool("Read"), false);
  assert.deepEqual(validateCommandPrefix("  npm   test  "), { ok: true, prefix: "npm test" });
  for (const raw of ['grep -E "^foo"', "echo 100%", "echo hi!", "npm test; rm", "touch /tmp/x/../", "ls ../foo", "npm test\nrm", "npm test\t"]) {
    assert.equal(validateCommandPrefix(raw).ok, false, raw);
  }
  assert.equal(validateCommandPrefix("   ").ok, false);
  assert.equal(validateCommandPrefix("x".repeat(201)).ok, false);
});

test("prefixes are not an argument sandbox; commands after the prefix may include options", () => {
  // Documented limitation: a prefix matches the start of the command, not its arguments.
  assert.equal(ruleMatches(rule({ tool: "Bash", commandPrefix: "find ." }), tool("Bash", { command: "find . -delete" })), true);
  assert.equal(ruleMatches(rule({ tool: "Bash", commandPrefix: "npm test --" }), tool("Bash", { command: "npm test -- --watch" })), true);
});
