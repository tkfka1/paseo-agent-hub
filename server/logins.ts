/**
 * Signing in to an AI tool on a host, from the hub. The hub starts the tool's own login command in a
 * terminal on the host (the user never types a command), finds the link and the code in what it
 * prints, and passes on a code the user pastes back. Nothing else is run: the commands are fixed here.
 */

/**
 * How the tool signs in:
 *  - "device": prints a link and a code; enter the code on any device (Codex, Grok).
 *  - "paste": prints a link; sign in there, and paste the code the page shows back (Claude, Antigravity).
 *  - "terminal": the tool asks its own questions (a menu, a slash command): a terminal is shown to answer them.
 */
export type LoginMode = "device" | "paste" | "terminal";

export interface LoginDef {
  provider: string;
  label: string;
  mode: LoginMode;
  /** The command on the host (the same on Linux, macOS and Windows). */
  command: string;
  /** Signs the tool out first: for the ones that refuse to sign in while signed in. */
  logout?: string;
  /** What to tell the user, when the command alone is not all there is to it. */
  hint?: string;
  /** Whether this command was run and its output read; the others are the tool's documented way. */
  verified: boolean;
}

export const LOGINS: LoginDef[] = [
  { provider: "claude", label: "Claude Code", mode: "paste", command: "claude auth login", logout: "claude auth logout", verified: true },
  { provider: "codex", label: "Codex", mode: "device", command: "codex login --device-auth", logout: "codex logout", verified: true },
  { provider: "kiro", label: "Kiro", mode: "terminal", command: "kiro-cli login --use-device-flow", logout: "kiro-cli logout", hint: "라이선스(Free는 Builder ID, Pro는 IAM Identity Center)를 고르라고 묻습니다. 아래 터미널에서 답하세요.", verified: true },
  { provider: "grok", label: "Grok", mode: "device", command: "grok login --device-auth", logout: "grok logout", verified: true },
  { provider: "antigravity", label: "Antigravity", mode: "paste", command: "agy login", logout: "agy logout", verified: true },
  { provider: "opencode", label: "OpenCode", mode: "terminal", command: "opencode auth login", hint: "로그인할 서비스를 고르라고 묻습니다. 아래 터미널에서 답하세요.", verified: false },
  { provider: "qwen-code", label: "Qwen Code", mode: "terminal", command: "qwen", hint: "열린 화면에서 /auth 를 입력해 로그인 방법을 고르세요. 끝나면 /quit 로 나옵니다.", verified: false },
  { provider: "copilot", label: "Copilot", mode: "terminal", command: "copilot login", hint: "GitHub 로그인 코드가 나오면 링크에서 입력하세요.", verified: false },
  { provider: "pi", label: "Pi", mode: "terminal", command: "pi", hint: "열린 화면에서 /login 을 입력해 서비스를 고르세요. 끝나면 /quit 로 나옵니다.", verified: false },
  { provider: "omp", label: "OMP", mode: "terminal", command: "omp", hint: "열린 화면에서 /login 을 입력해 서비스를 고르세요. 끝나면 /quit 로 나옵니다.", verified: false },
];

export const loginOf = (provider: string): LoginDef | undefined => LOGINS.find((l) => l.provider === provider);

/**
 * The script for one login. `relogin` signs the tool out first (the tool then refuses to sign in
 * twice); a logout that fails because there is nothing to sign out of does not stop the login.
 */
export function loginLine(def: LoginDef, options: { relogin?: boolean } = {}, windows = false): string {
  const first = options.relogin && def.logout ? `${def.logout}${windows ? "; " : " >/dev/null 2>&1; "}` : "";
  // The login must see a real terminal (it asks questions), so nothing is piped through anything else.
  return `${first}${def.command}`;
}

export interface LoginOutput {
  /** The page to sign in on. */
  url: string | null;
  /** The code to enter there (device mode). */
  code: string | null;
  /** The tool is waiting for something typed (the code the page shows, or an answer). */
  waiting: boolean;
  /** "Already logged in": it will not start before signing out. */
  signedIn: boolean;
}

// What terminals print around a link: hyperlink escapes, colors, cursor moves.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const OSC = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");
const CSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const plain = (text: string): string => text.replace(OSC, "").replace(CSI, "").replace(/\r/g, "");

/**
 * Reads the link and the code out of what a login command printed. The link is the first https
 * address; a long one a narrow terminal cut into lines is put back together (a line that runs to the
 * edge, followed by one with no spaces). The code is what follows "code" on its own line or after a
 * colon ("Code: ABCD-1234", "Enter this one-time code ...\n   ABCD-EFGH"): letters and digits in groups.
 */
export function parseLoginOutput(raw: string): LoginOutput {
  const text = plain(raw);
  const lines = text.split("\n");
  let url: string | null = null;
  for (const [i, line] of lines.entries()) {
    const m = line.match(/https?:\/\/\S+/);
    if (!m) continue;
    url = m[0];
    // A link cut at the end of a line goes on in the next one, if that one is a single word.
    for (let k = i + 1; k < lines.length && /^\S+$/.test(lines[k]) && !/^[A-Z0-9]{4}-[A-Z0-9]{4,}$/.test(lines[k]) && (line.length >= 70 || url.length >= 70); k++) url += lines[k];
    break;
  }
  if (url) url = url.replace(/[)\].,;>"']+$/, "");
  let code: string | null = null;
  const codeShape = /^[A-Z0-9]{3,6}(?:-[A-Z0-9]{3,8})+$/;
  for (const [i, line] of lines.entries()) {
    const inline = line.match(/\b(?:code|코드)\s*[:：]\s*([A-Z0-9-]{4,})\s*$/i);
    if (inline && codeShape.test(inline[1])) {
      code = inline[1];
      break;
    }
    if (/\bcode\b/i.test(line) && !/https?:/.test(line)) {
      // The code can come after a blank line (Grok).
      const next = (lines.slice(i + 1, i + 4).find((l) => l.trim()) ?? "").trim();
      if (codeShape.test(next)) {
        code = next;
        break;
      }
    }
  }
  const tail = lines.filter((l) => l.trim()).slice(-3).join("\n");
  return {
    url,
    code,
    waiting: /paste (?:the )?(?:authorization )?code|paste code|enter (?:the )?(?:authorization )?code|press enter|\? *$|> *$/i.test(tail),
    signedIn: /already logged in|already signed in|이미 로그인/i.test(text),
  };
}

/**
 * Why a login failed, from what it printed: the last line that says so ("Login failed: Device auth
 * timed out after 15 minutes", "error: ..."), so the message does not have to send the user to read the output.
 */
export function failureReason(raw: string): string | null {
  const lines = plain(raw)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\b(error|fail(ed|ure)?|invalid|expired|denied|timed out|cannot|unable|not authorized|forbidden|refused)\b/i.test(lines[i]) && !/https?:\/\//.test(lines[i])) return lines[i].replace(/^(error|login failed)\s*[:：]\s*/i, "").slice(0, 200);
  }
  return null;
}
