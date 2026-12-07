import { test } from "node:test";
import assert from "node:assert/strict";
import { parseProbe, periods, script } from "../server/localusage.ts";

// Monday 2026-12-07 15:00 KST
const NOW = Date.parse("2026-12-07T06:00:00Z");

test("periods count back to Monday and the 1st in Korean time", () => {
  assert.deepEqual(periods(NOW).map((p) => p.days), [0, 0, 6]);
  assert.deepEqual(periods(Date.parse("2026-12-10T06:00:00Z")).map((p) => p.days), [0, 3, 9]);
});

test("Kiro credits and OpenCode tokens are read from the probe output", () => {
  const out = [
    "__KIRO__",
    "Logged in with IAM Identity Center (https://example.awsapps.com/start)",
    "Email: someone@example.com",
    "Warning: Kiro CLI is running as root.",
    "Estimated Usage | resets on 2027-01-01 | KIRO POWER",
    "Credits (3243.50 of 10000 covered in plan), 32.4%",
    "Overages: Disabled",
    "__KIRO_END__",
    "__OC_today__",
    '{"range":{"from":1,"to":2},"sessions":0,"prompts":0,"steps":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,',
    "__OC_week__",
    '{"range":{"from":1,"to":2},"sessions":13,"prompts":56,"steps":707,"tokens":{"input":2043856,"output":322495,"reaso',
    'ning":55738,"cache":{"read":78731145,',
    "__OC_month__",
    "__HUB_DONE__",
  ].join("\n");
  const [kiro, oc] = parseProbe(out, NOW);
  assert.equal(kiro.displayName, "Kiro (so…@example.com)");
  assert.equal(kiro.planLabel, "KIRO POWER");
  assert.equal(kiro.windows[0].usedPct, 32.4);
  assert.equal(kiro.windows[0].resetsAt, "2027-01-01T00:00:00+09:00");
  assert.equal(kiro.details[0].value, "6,757 / 10,000");
  assert.deepEqual(oc.details.map((d) => d.value), ["0 토큰 · 요청 0", "2.4M 토큰 · 요청 56"]);
});

test("a host without the tools reports nothing; a broken Kiro reports why", () => {
  assert.deepEqual(parseProbe("__HUB_DONE__"), []);
  const [kiro] = parseProbe("__KIRO__\nerror: not logged in\n__KIRO_END__\n__HUB_DONE__");
  assert.equal(kiro.status, "error");
  assert.match(kiro.error!, /not logged in/);
});

test("Windows hosts get a PowerShell probe, others sh", () => {
  assert.equal(script(true, NOW).command, "powershell.exe");
  assert.equal(script(false, NOW).command, "sh");
  assert.match(script(false, NOW).args[1], /--days 6 --json/);
});

test("older CLIs: Kiro shows only the plan, OpenCode prints a table", () => {
  const out = [
    "__KIRO__",
    "Plan: KIRO POWER | 1 usage breakdowns",
    "__KIRO_END__",
    "__OC_today__",
    " OVERVIEW Sessions 0 Messages 0 Days 1 COST & TOKENS Total Cost $0.00 Input 0 Output 0 Cache Read 0",
    "__OC_week__",
    " OVERVIEW Sessions 3 Messages 42 Days 6 COST & TOKENS Total Cost $0.00 Input 1.2M Output 34K Cache Read 9.9M",
    "__OC_month__",
    "__HUB_DONE__",
  ].join("\n");
  const [kiro, oc] = parseProbe(out, NOW);
  assert.equal(kiro.planLabel, "KIRO POWER");
  assert.equal(kiro.status, "not_supported");
  assert.deepEqual(oc.details.map((d) => d.value), ["0 토큰 · 요청 0", "1.2M 토큰 · 요청 42"]);
});
