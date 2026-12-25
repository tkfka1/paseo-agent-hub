import { test } from "node:test";
import assert from "node:assert/strict";
import { LOGINS, failureReason, loginLine, loginOf, parseLoginOutput } from "../server/logins.ts";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

test("Claude: the link inside a terminal hyperlink, and the code to paste back", () => {
  const url = "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz";
  const out = `Opening browser to sign in…\nIf the browser didn't open, visit:\n${ESC}]8;;${url}${BEL}${url}${ESC}]8;;${BEL}\nPaste code here if prompted > `;
  const p = parseLoginOutput(out);
  assert.equal(p.url, url);
  assert.equal(p.code, null, "nothing to enter: the page shows the code, to paste here");
  assert.equal(p.waiting, true);
});

test("Codex: the link and the one-time code on the line after it", () => {
  const out = "Welcome to Codex [v0.180.0]\nFollow these steps:\n1. Open this link in your browser and sign in to your account\n   https://auth.openai.com/codex/device\n2. Enter this one-time code (expires in 15 minutes)\n   J48I-FTHNF\nContinue only if you started this login in Codex.";
  const p = parseLoginOutput(out);
  assert.deepEqual([p.url, p.code], ["https://auth.openai.com/codex/device", "J48I-FTHNF"]);
});

test("mCodex (codex-multi-auth): Open: and Code: on their own lines", () => {
  const p = parseLoginOutput("Device auth login\nOpen: https://auth.openai.com/codex/device\nCode: ABCD-1234\nThis code expires in 15 minutes. Never share it.");
  assert.deepEqual([p.url, p.code], ["https://auth.openai.com/codex/device", "ABCD-1234"]);
});

test("Grok: the link already holds the code, and the code is shown below it", () => {
  const p = parseLoginOutput("To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=94S5-ZASY\n  (Could not open browser automatically — open the URL above manually.)\nConfirm this code in your browser:\n  94S5-ZASY\nWaiting for authorization...");
  assert.equal(p.url, "https://accounts.x.ai/oauth2/device?user_code=94S5-ZASY");
  assert.equal(p.code, "94S5-ZASY");
});

test("Grok as the terminal shows it: blank lines between the lines", () => {
  const p = parseLoginOutput("\nTo sign in, open this URL in your browser:\n\n  https://accounts.x.ai/oauth2/device?user_code=29DN-9RBN\n\n  (Could not open browser automatically — open the URL above manually.)\n\nConfirm this code in your browser:\n\n  29DN-9RBN\n\nOnly continue with a code you requested.\n\nWaiting for authorization...");
  assert.deepEqual([p.url, p.code], ["https://accounts.x.ai/oauth2/device?user_code=29DN-9RBN", "29DN-9RBN"]);
});

test("Antigravity: a long link and the prompt for the code", () => {
  const p = parseLoginOutput("Browser sign-in isn't available here (no graphical display available); switching to manual code entry.\nOpen this URL in a browser to sign in with Google:\n  https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1.apps.googleusercontent.com&code_challenge=abc\nPaste the authorization code (or full callback URL) and press Enter:");
  assert.match(p.url!, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?access_type=offline&client_id=1/);
  assert.equal(p.code, null);
  assert.equal(p.waiting, true);
});

test("a link a narrow terminal cut into lines is put back together", () => {
  const long = "https://example.com/oauth/authorize?client_id=" + "a".repeat(40) + "&redirect_uri=https%3A%2F%2Fexample.com%2Fcb";
  const cut = `${long.slice(0, 80)}\n${long.slice(80)}\nPaste code here >`;
  assert.equal(parseLoginOutput(cut).url, long);
});

test("a tool that is already signed in says so", () => {
  assert.equal(parseLoginOutput("error: Already logged in, please logout with kiro-cli logout first").signedIn, true);
  assert.equal(parseLoginOutput("Opening browser").signedIn, false);
});

test("the commands: fixed, one per tool, and a re-login signs out first only when asked", () => {
  assert.deepEqual(LOGINS.map((l) => l.provider), ["claude", "codex", "kiro", "grok", "antigravity", "opencode", "qwen-code", "copilot", "pi", "omp"]);
  assert.equal(loginLine(loginOf("codex")!), "codex login --device-auth");
  assert.equal(loginLine(loginOf("codex")!, { relogin: true }), "codex logout >/dev/null 2>&1; codex login --device-auth");
  assert.equal(loginLine(loginOf("codex")!, { relogin: true }, true), "codex logout; codex login --device-auth");
  assert.equal(loginLine(loginOf("opencode")!, { relogin: true }), "opencode auth login", "no logout command: just the login");
  assert.equal(loginOf("muse"), undefined);
  for (const l of LOGINS) assert.match(l.command, /^[a-z-]+( [a-z-]+)*$/, `${l.provider}: only words and dashes, nothing a host shell would act on`);
});

test("why a login failed, from the last line that says so", () => {
  assert.equal(failureReason("Device auth login\nOpen: https://auth.openai.com/codex/device\nCode: ABCD-1234\nLogin failed: Device auth timed out after 15 minutes"), "Device auth timed out after 15 minutes");
  assert.equal(failureReason("Opening browser…\nerror: Already logged in, please logout with kiro-cli logout first"), "Already logged in, please logout with kiro-cli logout first");
  assert.equal(failureReason("Visit https://example.com/error?x=1\nPaste code here >"), null, "a link that says error is not a reason");
  assert.equal(failureReason(""), null);
});

test("signing in as another OpenAI account than the one asked for: the reason is the line the tool printed", () => {
  const out = "Device auth login\nOpen: https://auth.openai.com/codex/device\nCode: LQ7B-WW3FA\nThis code expires in 15 minutes. Never share it.\nRe-authentication failed: The authenticated Codex identity does not match the account requested for re-authentication. No saved credentials were changed.";
  assert.match(failureReason(out)!, /^Re-authentication failed: The authenticated Codex identity does not match/);
});
