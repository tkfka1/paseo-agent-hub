import { test } from "node:test";
import assert from "node:assert/strict";
import { dropIndex } from "../web/order.ts";

// Four cards 100px tall at 100, 210, 320, 430; the list shows 100..400 (the fourth is scrolled out).
const cards = ["a", "b", "c", "d"].map((key, i) => ({ key, top: 100 + i * 110, bottom: 200 + i * 110 }));
const list = { top: 100, bottom: 400 };

test("above the list (box header) puts it first, below it last", () => {
  assert.deepEqual(dropIndex(cards, "c", 50, list), { keys: ["a", "b", "d"], at: 0 });
  assert.deepEqual(dropIndex(cards, "a", 450, list), { keys: ["b", "c", "d"], at: 3 });
});

test("between visible cards by the pointer's height", () => {
  assert.equal(dropIndex(cards, "d", 120, list).at, 0, "top half of a");
  assert.equal(dropIndex(cards, "d", 180, list).at, 1, "bottom half of a -> before b");
  assert.equal(dropIndex(cards, "a", 330, list).at, 1, "top half of c, with a taken out");
});

test("cards scrolled out of view are ignored", () => {
  assert.equal(dropIndex(cards, "b", 395, list).at, 3, "past the last visible card goes last, not before the hidden one");
});

test("no list rendered (empty box) puts it first", () => {
  assert.deepEqual(dropIndex([], "x", 300, null), { keys: [], at: 0 });
});

test("usage: the same account on several hosts is shown once, with the other hosts listed", async () => {
  const { mergeAccounts, accountKey } = await import("../web/usage.ts");
  const w = (label: string, used: number, resetsAt: string) => ({ id: label, label, usedPct: used, resetsAt });
  const p = (providerId: string, displayName: string, windows: any[]) => ({ providerId, displayName, status: "ok", planLabel: null, windows, balances: [], details: [] });
  const claude = () => p("claude", "Claude (me@example.com)", [w("Session", 100, "2026-12-08T11:50:00Z"), w("Weekly", 15, "2026-12-14T14:00:00Z")]);
  const hosts = [
    { hostId: "a", label: "A", providers: [claude(), p("antigravity", "Antigravity", [w("Gemini · Weekly", 99.79, "2026-12-14T14:53:10Z")]), p("kiro", "Kiro (ki…@example.com)", [w("월간", 8, "2027-01-01T00:00:00Z")])] },
    { hostId: "b", label: "B", providers: [claude(), p("antigravity", "Antigravity", [w("Gemini · Weekly", 19.5, "2026-12-13T16:21:00Z")]), p("kiro", "Kiro (tk…@korea.com)", [w("월간", 100, "2027-01-01T00:00:00Z")]), p("opencode", "OpenCode", [])] },
    { hostId: "c", label: "C", providers: [claude(), p("antigravity", "Antigravity", [w("Gemini · Weekly", 99.79, "2026-12-14T14:53:40Z")]), p("kiro", "Kiro (tk…@korea.com)", [w("월간", 100, "2027-01-01T00:00:00Z")]), p("opencode", "OpenCode", [])] },
  ];
  const out = mergeAccounts(hosts as any);
  const names = out.map((h) => h.providers.map((x) => x.displayName));
  assert.deepEqual(names[0], ["Claude (me@example.com)", "Antigravity", "Kiro (ki…@example.com)"]);
  // Antigravity on B has other limits: another account. Kiro korea is new on B. OpenCode has no limits: never merged.
  assert.deepEqual(names[1], ["Antigravity", "Kiro (tk…@korea.com)", "OpenCode"]);
  assert.deepEqual(names[2], ["OpenCode"]);
  assert.deepEqual((out[0].providers[0] as any).alsoOn, ["B", "C"]);
  assert.deepEqual((out[0].providers[1] as any).alsoOn, ["C"]);
  assert.deepEqual((out[1].providers[1] as any).alsoOn, ["C"]);
  assert.equal(out[2].merged, 3);
  assert.equal(accountKey(p("opencode", "OpenCode", []) as any), null);
});

test("usage reset text: relative time and the clock time", async () => {
  const { resetText } = await import("../web/components/UsageWidget.tsx");
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime(); // local noon
  assert.match(resetText(new Date(now + (3 * 60 + 5) * 60_000).toISOString(), now), /^3시간 5분 뒤 \(오늘 .*3:05\)$/);
  assert.match(resetText(new Date(now + 40 * 60_000).toISOString(), now), /^40분 뒤 \(오늘 /);
  assert.match(resetText(new Date(now + 20 * 3_600_000).toISOString(), now), /^20시간 0분 뒤 \(내일 /);
  assert.match(resetText(new Date(now + 6 * 86_400_000).toISOString(), now), /^6일 뒤 \(12\/14\(/);
  assert.equal(resetText(null, now), "초기화 시각 모름");
  assert.equal(resetText(new Date(now - 1000).toISOString(), now), "곧 초기화");
});

test("정렬: name, status, created and recent orders for the cards in a box", async () => {
  const { compareAgents } = await import("../web/order.ts");
  const a = (id: string, o: Record<string, unknown>) => ({ id, hostId: "h", title: id, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null, ...o }) as never;
  const list = [
    a("다", { createdAt: "2026-12-03T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z" }),
    a("가", { createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z", status: "running" }),
    a("나", { createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", status: "error" }),
    a("라", { createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", pendingPermissions: [{ id: "p" }] }),
  ];
  const ids = (s: Parameters<typeof compareAgents>[0]) => [...list].sort(compareAgents(s)).map((x: { id: string }) => x.id).join("");
  assert.equal(ids("name"), "가나다라");
  assert.equal(ids("status"), "라나가다", "확인 필요, 오류, 실행 중, 대기");
  assert.equal(ids("created"), "라다나가", "newest first");
  assert.equal(ids("recent"), "가다나라");
});
