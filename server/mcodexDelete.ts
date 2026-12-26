/**
 * Deleting one account of mcodex's pool from the hub. mcodex (codex-multi-auth) has no command for it,
 * only a menu. This runs its own delete (`handleManageAction`, the code the menu calls) on the host,
 * so the pool, the pinned account and the sessions' account numbers are fixed up the way the menu does
 * it, and keeps a copy of the accounts file first. It refuses if the account at that number is not the
 * one the page showed (the list changed meanwhile).
 */

/** The program that runs on the host (node, ES module). Arguments: the account number (1-based), its e-mail. */
export const DELETE_PROGRAM = String.raw`
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const say = (o) => console.log("__MCODEX_DELETE__" + JSON.stringify(o));
const run = (c, a) => { try { return execFileSync(c, a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], shell: process.platform === "win32" }).trim(); } catch { return ""; } };
function packageRoot() {
  const candidates = [];
  const g = run("npm", ["root", "-g"]);
  if (g) candidates.push(join(g, "codex-multi-auth"));
  const bin = run(process.platform === "win32" ? "where" : "which", ["codex-multi-auth"]).split(/\r?\n/)[0];
  if (bin) { try { let d = dirname(realpathSync(bin)); for (let i = 0; i < 6; i++, d = dirname(d)) candidates.push(d); } catch {} }
  for (const c of candidates) {
    try { if (JSON.parse(readFileSync(join(c, "package.json"), "utf8")).name === "codex-multi-auth") return c; } catch {}
  }
  return null;
}
try {
  const number = Number(process.argv[2]);
  const email = String(process.argv[3] ?? "").trim().toLowerCase();
  if (!Number.isInteger(number) || number < 1) throw new Error("계정 번호가 올바르지 않습니다.");
  const root = packageRoot();
  if (!root) throw new Error("이 호스트에서 codex-multi-auth를 찾지 못했습니다.");
  const st = await import(pathToFileURL(join(root, "dist/lib/storage.js")).href);
  const actions = await import(pathToFileURL(join(root, "dist/lib/codex-manager/login-menu-actions.js")).href);
  if (typeof actions.handleManageAction !== "function" || typeof st.loadAccounts !== "function") throw new Error("이 버전의 codex-multi-auth는 허브에서 지울 수 없습니다. 계정 관리 화면을 쓰세요.");
  st.setStoragePath(null);
  const storage = await st.loadAccounts();
  const index = number - 1;
  const account = storage?.accounts?.[index];
  if (!account) throw new Error("그 번호의 계정이 없습니다. 목록을 다시 불러온 뒤 해 주세요.");
  // The page may show the e-mail masked (am***@***.com): a * stands for any letters.
  const same = email.includes("*") ? new RegExp("^" + email.split("*").map((p) => p.replace(/[.+?^$()|{}\[\]\\]/g, "\\$&")).join(".*") + "$") : null;
  const have = String(account.email ?? "").trim().toLowerCase();
  if (email && (same ? !same.test(have) : have !== email)) throw new Error("그 번호의 계정이 화면에 보이던 계정과 다릅니다. 목록을 다시 불러온 뒤 해 주세요.");
  const file = st.getStoragePath();
  let backup = null;
  if (existsSync(file)) { backup = file + ".bak-hub-" + new Date().toISOString().replace(/[:.]/g, "-"); copyFileSync(file, backup); }
  const before = storage.accounts.length;
  await actions.handleManageAction(storage, { deleteAccountIndex: index });
  const after = (await st.loadAccounts())?.accounts?.length ?? 0;
  if (after !== before - 1) throw new Error("지우지 못했습니다 (계정 수가 그대로입니다).");
  say({ ok: true, deleted: number, left: after, backup });
} catch (e) {
  say({ ok: false, error: String(e && e.message || e) });
}
`;

/** The command that runs the program on the host, with the account number and e-mail as arguments. */
export function deleteLine(account: number, email: string, windows: boolean): string {
  const b64 = Buffer.from(DELETE_PROGRAM, "utf8").toString("base64");
  const safeEmail = email.replace(/[^A-Za-z0-9@._+*-]/g, "");
  return windows
    ? `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | node --input-type=module - ${account} '${safeEmail}'`
    : `echo '${b64}' | base64 -d | node --input-type=module - ${account} '${safeEmail}'`;
}

export interface DeleteResult {
  ok: boolean;
  error?: string;
  deleted?: number;
  left?: number;
  backup?: string | null;
}

/** What the program printed: its one result line. */
export function parseDeleteOutput(output: string): DeleteResult {
  const line = output.split("\n").map((l) => l.trim()).reverse().find((l) => l.startsWith("__MCODEX_DELETE__"));
  if (!line) return { ok: false, error: "호스트가 결과를 돌려주지 않았습니다 (node가 있어야 합니다)." };
  try {
    return JSON.parse(line.slice("__MCODEX_DELETE__".length)) as DeleteResult;
  } catch {
    return { ok: false, error: "호스트의 결과를 읽지 못했습니다." };
  }
}
