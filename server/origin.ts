type HeaderValue = string | string[] | undefined;

const first = (value: HeaderValue): string | undefined => (Array.isArray(value) ? value[0] : value);

/**
 * Same-origin check for browser requests and WebSocket upgrades.
 * Requests without an Origin header (curl, scripts, server-to-server) are left to token auth.
 * When HUB_PUBLIC_URL is set, only that origin is accepted; otherwise the request Host/X-Forwarded-Host must match.
 */
export function isAllowedOrigin(headers: Record<string, HeaderValue>, publicUrl: string | null): boolean {
  const raw = first(headers.origin);
  if (!raw) return true;
  let origin: URL;
  try {
    origin = new URL(raw);
  } catch {
    return false;
  }
  if (publicUrl) {
    try {
      return origin.origin === new URL(publicUrl).origin;
    } catch {
      return false;
    }
  }
  const host = (first(headers["x-forwarded-host"]) ?? first(headers.host) ?? "").split(",")[0].trim().toLowerCase();
  if (!host) return false;
  return origin.host.toLowerCase() === host;
}
