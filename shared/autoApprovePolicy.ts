/**
 * Auto-approve shell policy shared by the server and the web permission card.
 *
 * Keeping shell-tool classification and prefix validation here ensures the UI enables the
 * prefix field and rejects unsafe prefixes in exactly the same cases the server enforces.
 * This module must stay free of Node/DOM APIs so both builds can import it.
 */

/** Shell tools are refused for prefix-less rules; the list can grow without weakening safety. */
export const SHELL_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "sh",
  "zsh",
  "fish",
  "ksh",
  "csh",
  "tcsh",
  "dash",
  "powershell",
  "pwsh",
  "cmd",
  "cmd.exe",
  "shell",
  "terminal",
  "exec",
  "execute",
  "exec_command",
  "execute_command",
  "run_command",
  "run_shell_command",
  "shell_command",
]);

/** Case-insensitive shell-tool classification (provider tool names vary in casing). */
export function isShellTool(name: string): boolean {
  return typeof name === "string" && SHELL_TOOLS.has(name.toLowerCase());
}

/** Chaining, redirection, substitution, escapes and control characters (including newlines/tabs). */
export const UNSAFE_SHELL = /[;&|`$<>^%!\n\r\\(){}]|[\x00-\x1f\x7f\u2028\u2029]/;
/** A `..` path segment, not the `..` in a git range such as HEAD..main. */
export const PATH_TRAVERSAL = /(?:^|[\s/"'=])\.\.(?=$|[\s/"'])/;

export function hasUnsafeShellChars(text: string): boolean {
  return UNSAFE_SHELL.test(text);
}

export function hasPathTraversal(text: string): boolean {
  return PATH_TRAVERSAL.test(text);
}

/** Trims outer whitespace and collapses runs of spaces for matching and storage. */
export function normalizeCommandSpaces(text: string): string {
  return text.trim().replace(/ +/g, " ");
}

export type CommandPrefixIssue = "unsafe-characters" | "path-traversal" | "empty" | "too-long" | "invalid";

/**
 * Validates a raw shell command prefix exactly as the server stores it.
 * Checks raw input before normalization so leading/trailing control characters cannot hide.
 */
export function validateCommandPrefix(raw: string): { ok: true; prefix: string } | { ok: false; issue: CommandPrefixIssue } {
  if (typeof raw !== "string") return { ok: false, issue: "invalid" };
  if (hasUnsafeShellChars(raw)) return { ok: false, issue: "unsafe-characters" };
  if (hasPathTraversal(raw)) return { ok: false, issue: "path-traversal" };
  const prefix = normalizeCommandSpaces(raw);
  if (!prefix) return { ok: false, issue: "empty" };
  if (prefix.length > 200) return { ok: false, issue: "too-long" };
  if (hasUnsafeShellChars(prefix) || hasPathTraversal(prefix)) return { ok: false, issue: "invalid" };
  return { ok: true, prefix };
}

/**
 * The tool a permission request is for, as rules name it. Kiro (ACP) names a shell request after its
 * command ("Running: git status") with the command in input.command: that is its "execute" tool.
 * Tool calls such as "Running: @paseo/list_agents" carry no command and keep their own name.
 */
export function ruleToolOf(name: string, input: unknown): string {
  if (typeof name !== "string" || !name.startsWith("Running: ")) return name;
  const command = (input as { command?: unknown } | null | undefined)?.command;
  return typeof command === "string" && command.trim() ? "execute" : name;
}

/** A request's input: Claude and Codex send it as `input`; ACP agents (Kiro) only in `detail.input`. */
export function requestInputOf(request: { input?: unknown; detail?: unknown } | null | undefined): Record<string, unknown> | undefined {
  const own = request?.input;
  if (own && typeof own === "object" && !Array.isArray(own)) return own as Record<string, unknown>;
  const nested = (request?.detail as { input?: unknown } | undefined)?.input;
  return nested && typeof nested === "object" && !Array.isArray(nested) ? (nested as Record<string, unknown>) : undefined;
}
