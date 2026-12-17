/** A database URL safe to print in test names: no userinfo, query values or fragment. */
export function redactDatabaseUrl(value: string): string {
  try {
    const url = new URL(value);
    const auth = url.username || url.password ? "…@" : "";
    return `${url.protocol}//${auth}${url.host}${url.pathname}${url.search ? "?…" : ""}`;
  } catch {
    return "<invalid database url>";
  }
}
