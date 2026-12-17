import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { ruleMatches, type AutoRule } from "../server/autoapprove.ts";
import { propertyOptions } from "./property.ts";

const rule = (patch: Partial<AutoRule>): AutoRule => ({ id: "r", enabled: true, scope: { type: "all" }, tool: "Bash", createdAt: "", ...patch });
const shell = (command: string) => ({ id: "p", kind: "tool", name: "Bash", input: { command } });
const DANGEROUS = [";", "&", "|", "`", "$", ">", "<", "^", "%", "!", "\n", "\r", "\\", "(", ")", "{", "}", "\t", "\0", " && rm -rf /", " | sh", "$(id)", "`id`"];
const safeWord = fc.stringMatching(/^[A-Za-z0-9_-]+$/);

test("property: shell prefixes never match chaining, redirection, substitution or control characters", () => {
  fc.assert(
    fc.property(safeWord, safeWord, fc.constantFrom(...DANGEROUS), (prefix, arg, dangerous) => {
      const r = rule({ tool: "Bash", commandPrefix: prefix });
      const command = `${prefix} ${arg}${dangerous}`;
      assert.equal(ruleMatches(r, shell(command)), false, `unsafe command matched: ${JSON.stringify(command)}`);
      const badPrefix = rule({ tool: "Bash", commandPrefix: `${prefix} ${dangerous}` });
      assert.equal(ruleMatches(badPrefix, shell(prefix)), false, `unsafe prefix matched: ${JSON.stringify(badPrefix.commandPrefix)}`);
    }),
    propertyOptions(400),
  );
});

test("property: appending any suffix to a safe prefix stays rejected unless separated by a word boundary", () => {
  const safeArg = fc.option(safeWord, { nil: "" });
  fc.assert(
    fc.property(safeWord, safeWord, safeArg, (prefix, suffix, args) => {
      const r = rule({ tool: "Bash", commandPrefix: prefix });
      assert.equal(ruleMatches(r, shell(prefix)), true, "the prefix itself matches");
      assert.equal(ruleMatches(r, shell(args ? `${prefix} ${args}` : prefix)), true, "whole-word arguments match");
      assert.equal(ruleMatches(r, shell(`${prefix}${suffix}`)), false, "a longer word is a different command");
    }),
    propertyOptions(300),
  );
});

test("property: whitespace around prefix and command is normalized", () => {
  fc.assert(
    fc.property(safeWord, safeWord, (prefix, arg) => {
      const r = rule({ tool: "Bash", commandPrefix: `  ${prefix}   ${arg}  ` });
      assert.equal(ruleMatches(r, shell(` ${prefix}    ${arg}`)), true);
    }),
    propertyOptions(200),
  );
});

test("property: directory prefixes keep their containment and reject traversal", () => {
  const dir = fc.stringMatching(/^[A-Za-z0-9_-]+$/);
  fc.assert(
    fc.property(dir, (name) => {
      const prefix = `touch /tmp/${name}/`;
      const r = rule({ tool: "Bash", commandPrefix: prefix });
      assert.equal(ruleMatches(r, shell(`touch /tmp/${name}/file`)), true);
      assert.equal(ruleMatches(r, shell(`touch /tmp/${name}/../secret`)), false);
      assert.equal(ruleMatches(r, shell(`touch /tmp/${name}/a/../b`)), false);
      assert.equal(ruleMatches(rule({ tool: "Bash", commandPrefix: `touch /tmp/${name}/../` }), shell(`touch /tmp/${name}/x`)), false);
    }),
    propertyOptions(200),
  );
});

test("property: disabled rules, non-tool requests and other tools never match", () => {
  const nameArb = fc.constantFrom("Bash", "bash", "Read", "Write", "shell", "terminal", "exec_command", "run_shell_command");
  const kindArb = fc.constantFrom("tool", "plan", "question", "mode", undefined);
  fc.assert(
    fc.property(nameArb, nameArb, kindArb, safeWord, (ruleTool, requestTool, kind, command) => {
      const request = { id: "p", kind, name: requestTool, input: { command } };
      const r = rule({ tool: ruleTool });
      assert.equal(ruleMatches(rule({ ...r, enabled: false }), request), false);
      if (kind !== "tool") assert.equal(ruleMatches(r, request), false);
      if (ruleTool !== requestTool) assert.equal(ruleMatches(r, request), false);
    }),
    propertyOptions(300),
  );
});

test("property: enabled non-shell tool rules match their exact tool and no shell-like input", () => {
  const nonShell = fc.constantFrom("Read", "Write", "WebFetch", "MCPTool");
  const input = fc.dictionary(
    fc.string({ minLength: 1, maxLength: 8 }).filter((key) => key !== "command" && key !== "cmd"),
    fc.jsonValue(),
  );
  fc.assert(
    fc.property(nonShell, input, (name, body) => {
      const r = rule({ tool: name });
      assert.equal(ruleMatches(r, { id: "p", kind: "tool", name, input: body }), true, "enabled exact non-shell rule matches");
      assert.equal(ruleMatches(rule({ tool: name, enabled: false }), { id: "p", kind: "tool", name, input: body }), false);
    }),
    propertyOptions(200),
  );
});

test("property: prefix-less rules never match shell tools or unknown tools carrying a command", () => {
  const shellNames = fc.constantFrom(
    "Bash",
    "bash",
    "sh",
    "zsh",
    "fish",
    "powershell",
    "pwsh",
    "cmd",
    "cmd.exe",
    "shell",
    "Shell",
    "exec_command",
    "execute_command",
    "run_command",
    "run_shell_command",
    "terminal",
    "execute",
  );
  fc.assert(
    fc.property(shellNames, fc.string({ maxLength: 30 }), (name, command) => {
      assert.equal(ruleMatches(rule({ tool: name }), { id: "p", kind: "tool", name, input: { command } }), false);
    }),
    propertyOptions(200),
  );
  for (const name of ["Bash", "sh", "zsh", "powershell", "pwsh", "cmd", "run_command", "execute", "unknown_shell"]) {
    assert.equal(ruleMatches(rule({ tool: name }), { id: "p", kind: "tool", name, input: { command: "ls" } }), false, name);
  }
});
