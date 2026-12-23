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

test("background collection: due hosts are asked on a tick, requests only read the cache", async () => {
  const { LocalUsage } = await import("../server/localusage.ts");
  let probes = 0;
  const conn = {
    workspaces: new Map([["w", {}]]),
    isWindows: false,
    runProbe: async () => (probes++, "__KIRO__\nEstimated Usage | resets on 2027-01-01 | KIRO POWER\nCredits (10 of 100 covered in plan), 10%\n__KIRO_END__\n__HUB_DONE__"),
  } as any;
  const u = new LocalUsage(() => [{ id: "h", status: "online" }], () => conn);
  assert.equal((await u.get("h", "H", false)).pending, true);
  assert.equal(probes, 0);
  u.tick();
  await new Promise((r) => setTimeout(r, 10));
  const got = await u.get("h", "H", false);
  assert.equal(got.providers[0].windows[0].usedPct, 10);
  u.tick(); // not due again
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(probes, 1);
  // After something changed on the host (a login): asked again at once, and the page gets the new answer.
  await u.get("h", "H", true); // the refresh button waits two minutes between asks
  assert.equal(probes, 1);
  await u.refreshNow("h");
  assert.equal(probes, 2);
});

test("codex-multi-auth pool: one entry per account with 5-hour and weekly windows", () => {
  const pool = {
    accounts: [
      { index: 0, label: "Account 1 (Token account [id:3ccf0f], am***@***.com, id:3ccf0f)", enabled: true, current: true, quota: { status: 200, planType: "plus", primary: { usedPercent: 40, resetAtMs: 1796683002970 }, secondary: { usedPercent: 51, resetAtMs: 1796888271970 } } },
      { index: 1, label: "Account 2 (Token account [id:1c3099], li***@***.cc, id:1c3099)", enabled: true, current: false, quota: { status: 401 } },
    ],
  };
  const b64 = Buffer.from(JSON.stringify(pool)).toString("base64");
  const wrapped = (b64.match(/.{1,50}/g) ?? []).join("\n"); // terminal line wrapping
  const [a, b] = parseProbe(`__MCODEX__\n${wrapped}\n__MCODEX_END__\n__HUB_DONE__`, NOW);
  assert.equal(a.displayName, "mCodex · Account 1 (am***@***.com)");
  assert.equal(a.providerId, "mcodex", "mcodex's accounts are not the host's Codex login");
  assert.equal(a.planLabel, "plus · 사용 중");
  assert.deepEqual(a.windows.map((w) => [w.label, w.usedPct]), [["5시간", 40], ["주간", 51]]);
  assert.equal(b.status, "error");
  assert.match(b.error!, /401/);
  // With what `status --json` says: a signed-out account says to sign in again, with the way to it.
  const status = "login=1;paused=";
  const [, c] = parseProbe(`__MCODEX__\n${wrapped}\n__MCODEX_END__\n__MCODEX_STATUS__\n${status}\n__MCODEX_STATUS_END__\n__HUB_DONE__`, NOW);
  assert.equal(c.status, "error");
  assert.match(c.error!, /다시 로그인/);
  assert.deepEqual(c.action, { label: "다시 로그인", href: "#/tools/mcodex" });
  // Turned off: no login asked for, and it says so.
  const [, off] = parseProbe(`__MCODEX__\n${wrapped}\n__MCODEX_END__\n__MCODEX_STATUS__\nlogin=1;paused=1\n__MCODEX_STATUS_END__\n__HUB_DONE__`, NOW);
  assert.equal(off.status, "disabled");
  assert.equal(off.error, null);
  assert.equal(off.action, undefined);
  assert.match(off.planLabel!, /꺼짐/);
});
