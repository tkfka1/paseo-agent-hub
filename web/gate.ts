/**
 * Detects a sign-in proxy in front of the hub (any SSO or access gateway). When the page was
 * restored from the browser's memory, its API calls get redirected to the proxy's login page,
 * which fetch() cannot follow. Reloading the page lets the proxy show its login right away.
 */
const KEY = "agent-hub:gate-reload";

export class GateError extends Error {
  constructor() {
    super("앞단 인증이 필요합니다. 페이지를 새로 엽니다.");
  }
}

/** True when a same-origin API response is a redirect away (the proxy asking for sign-in). */
export function isGateResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || (response.redirected && new URL(response.url).origin !== location.origin);
}

export function gateRequired(): void {
  const last = Number(sessionStorage.getItem(KEY) ?? 0);
  // At most one automatic reload every 20 s; after that the banner offers a button.
  if (Date.now() - last > 20_000) {
    sessionStorage.setItem(KEY, String(Date.now()));
    location.reload();
    return;
  }
  window.dispatchEvent(new Event("agent-hub:gate"));
}

/** Quick check used before reconnecting; resolves to "ok", "gate", or "offline". */
export async function probeGate(): Promise<"ok" | "gate" | "out" | "offline"> {
  try {
    const r = await fetch("/api/session", { credentials: "same-origin", redirect: "manual", cache: "no-store" });
    if (isGateResponse(r)) return "gate";
    if (!r.ok) return "offline";
    const s = (await r.json()) as { authenticated?: boolean };
    return s.authenticated ? "ok" : "out";
  } catch {
    return navigator.onLine === false ? "offline" : "gate";
  }
}
