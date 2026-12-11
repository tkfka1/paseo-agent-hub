/**
 * A question push opens #/…?open=<agent>&ask=<request id>. The id is kept here (phones redirect to the
 * agent page and drop the query) until that question's prompt appears and takes it.
 */
let asked: string | null = null;

function note(): void {
  const m = location.hash.match(/[?&]ask=([^&]+)/);
  if (m) asked = decodeURIComponent(m[1]);
}
if (typeof window !== "undefined") {
  note();
  window.addEventListener("hashchange", note);
}

/** True once for the question the push was about. */
export function takeAsk(requestId: string): boolean {
  if (!asked || asked !== requestId) return false;
  asked = null;
  return true;
}
