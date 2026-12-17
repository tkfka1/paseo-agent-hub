import { test } from "node:test";
import assert from "node:assert/strict";
import * as fc from "fast-check";
import { ruleMatches, type AutoRule } from "../server/autoapprove.ts";

const rule = (patch: Partial<AutoRule>): AutoRule => ({ id: "r", enabled: true, scope: { type: "all" }, tool: "Bash", createdAt: "", ...patch });
const shell = (command: string) => ({ id: "p", kind: "tool", name: "Bash", input: { command } });
const UNSAFE = /[;&|`$<>\n\r\\(){}]/;

test("property: a shell rule never approves a command with chaining, redirection or substitution", () => {
  fc.assert(
    fc.property(
      fc.string({ maxLength: 30 }),
      fc.string({ maxLength: 120 }),
      (prefix, command) => {
        const r = rule({ tool: "Bash", commandPrefix: prefix });
        if (ruleMatches(r, shell(command))) {
          assert.equal(UNSAFE.test(command), false, `unsafe command matched: ${JSON.stringify(command)}`);
          const p = prefix.trim().replace(/\s+/g, " ");
          const c = command.trim().replace(/\s+/g, " ");
          assert.ok(p.length > 0, "an empty prefix cannot approve anything");
          assert.ok(
            c === p || c.startsWith(p + " ") || (p.endsWith("/") && c.startsWith(p)),
            `${JSON.stringify(command)} must stay inside ${JSON.stringify(prefix)}`,
          );
        }
      },
    ),
    { numRuns: 1000 },
  );
});

test("property: appending any suffix to a safe prefix stays rejected unless separated by a word boundary", () => {
  const safeWord = fc.stringMatching(/^[A-Za-z0-9._-]+$/);
  const safeArg = fc.option(safeWord, { nil: "" });
  fc.assert(
    fc.property(safeWord, safeWord, safeArg, (prefix, suffix, args) => {
      const r = rule({ tool: "Bash", commandPrefix: prefix });
      assert.equal(ruleMatches(r, shell(prefix)), true, "the prefix itself matches");
      assert.equal(ruleMatches(r, shell(args ? `${prefix} ${args}` : prefix)), true, "whole-word arguments match");
      assert.equal(ruleMatches(r, shell(`${prefix}${suffix}`)), false, "a longer word is a different command");
    }),
    { numRuns: 500 },
  );
});

test("property: disabled rules, non-tool requests and other tools never match", () => {
  const nameArb = fc.constantFrom("Bash", "bash", "Read", "Write", "shell", "terminal", "exec_command", "run_shell_command");
  const kindArb = fc.constantFrom("tool", "plan", "question", "mode", undefined);
  fc.assert(
    fc.property(
      nameArb,
      nameArb,
      kindArb,
      fc.string({ maxLength: 40 }),
      fc.string({ maxLength: 80 }),
      (ruleTool, requestTool, kind, prefix, command) => {
        const request = { id: "p", kind, name: requestTool, input: { command } };
        const r = rule({ tool: ruleTool, commandPrefix: prefix });
        assert.equal(ruleMatches(rule({ ...r, enabled: false }), request), false);
        if (kind !== "tool") assert.equal(ruleMatches(r, request), false);
        if (ruleTool !== requestTool) assert.equal(ruleMatches(r, request), false);
      },
    ),
    { numRuns: 500 },
  );
});

test("property: non-shell tools match without a prefix and shell tools never do", () => {
  fc.assert(
    fc.property(fc.constantFrom("Read", "Write", "Bash", "shell", "exec_command", "terminal"), fc.dictionary(fc.string(), fc.jsonValue()), (name, input) => {
      const r = rule({ tool: name });
      const shellTool = ["Bash", "bash", "shell", "Shell", "exec_command", "run_shell_command", "terminal"].includes(name);
      assert.equal(ruleMatches(r, { id: "p", kind: "tool", name, input }), !shellTool);
    }),
    { numRuns: 300 },
  );
});
