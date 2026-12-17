/** The link and code `codex-multi-auth login --device-auth` prints ("Open: …", "Code: …"), once it has. */
export function deviceLogin(output: string): { url: string; code: string } | null {
  const text = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const url = text.match(/Open:\s*(https:\/\/\S+)/)?.[1];
  const code = text.match(/Code:\s*([A-Z0-9][A-Z0-9-]{3,})/)?.[1];
  return url && code ? { url, code } : null;
}
