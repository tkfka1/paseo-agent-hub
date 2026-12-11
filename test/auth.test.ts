import { test } from "node:test";
import assert from "node:assert/strict";
import { AttemptLimiter, readCookie } from "../server/auth.ts";

test("limiter allows `limit` attempts per window and per key", () => {
  const limiter = new AttemptLimiter(3, 60_000);
  assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow("ip-a")), [true, true, true, false]);
  assert.equal(limiter.allow("ip-b"), true);
});

test("readCookie finds one cookie among several", () => {
  assert.equal(readCookie("a=1; agent_hub_session=abc; b=2", "agent_hub_session"), "abc");
  assert.equal(readCookie(undefined, "x"), undefined);
});

test("아이디·비밀번호: set, check, wrong name or password, change signs others out", async () => {
  const { TokenAuth, accountProblem } = await import("../server/auth.ts");
  const { memoryStorage } = await import("./helpers.ts");
  const storage = memoryStorage();
  const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage });
  await auth.loadAccount(storage);
  assert.equal(auth.hasAccount(), false);
  const before = auth.issueSession().value;
  assert.ok(auth.checkSession(before), "a session works before an account exists");
  await auth.setAccount("tkfka", "correct horse battery");
  assert.ok(await auth.checkPassword("tkfka", "correct horse battery"));
  assert.ok(await auth.checkPassword("TKFKA", "correct horse battery"), "user name ignores case");
  assert.ok(!(await auth.checkPassword("tkfka", "wrong password!")));
  assert.ok(!(await auth.checkPassword("someone", "correct horse battery")));
  assert.ok(!auth.checkSession(before), "setting the account signs out older sessions");
  const after = auth.issueSession().value;
  assert.ok(auth.checkSession(after));
  await auth.setAccount("tkfka", "another long secret");
  assert.ok(!auth.checkSession(after), "changing the password signs out again");
  assert.ok(!(storage.data.get("account") as { hash: string }).hash.includes("another"), "only a hash is stored");
  // a restart reads the account back
  const again = (await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage })).auth;
  await again.loadAccount(storage);
  assert.ok(await again.checkPassword("tkfka", "another long secret"));
  assert.equal(accountProblem("ab", "longenough"), "아이디는 영문, 숫자, . _ @ - 로 3~40자입니다.");
  assert.equal(accountProblem("tkfka", "short"), "비밀번호는 8자 이상입니다.");
  assert.match(accountProblem("tkfka", "mytkfka123") ?? "", /아이디를 넣지/);
  assert.equal(accountProblem("tkfka", "correct horse battery"), null);
});

test("다른 기기 모두 로그아웃: older sessions stop, with or without an account, and it survives a restart", async () => {
  const { TokenAuth } = await import("../server/auth.ts");
  const { memoryStorage } = await import("./helpers.ts");
  const storage = memoryStorage();
  const make = async () => { const { auth } = await TokenAuth.create({ token: "t".repeat(24), dataDir: "/tmp", sessionDays: 7, storage }); await auth.loadAccount(storage); return auth; };
  const auth = await make();
  const a = auth.issueSession().value;
  await auth.signOutEverywhere();
  assert.ok(!auth.checkSession(a));
  const b = auth.issueSession().value;
  assert.ok(auth.checkSession(b));
  assert.ok(!(await make()).checkSession(a), "still out after a restart");
  assert.ok((await make()).checkSession(b));
  await auth.setAccount("tkfka", "correct horse battery");
  assert.ok(!auth.checkSession(b));
  const c = auth.issueSession().value;
  await auth.signOutEverywhere();
  assert.ok(!auth.checkSession(c), "with an account too");
});

test("passkeys are bound to the public address; without one only localhost", async () => {
  const { relyingParty } = await import("../server/passkeys.ts");
  assert.deepEqual(relyingParty("https://hub.example.com", "https://evil.example"), { rpID: "hub.example.com", origin: "https://hub.example.com" }, "the browser's Origin header does not choose");
  assert.deepEqual(relyingParty(null, "http://localhost:7070"), { rpID: "localhost", origin: "http://localhost:7070" });
  assert.equal(relyingParty(null, "https://hub.example.com"), null, "not without HUB_PUBLIC_URL");
  assert.equal(relyingParty("http://hub.example.com", undefined), null, "https only");
  assert.equal(relyingParty(null, undefined), null);
});
