import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Where the hub's own browser may go. The hub runs next to the services it manages, so a page an agent
 * opens must not reach loopback, private networks, link-local addresses (cloud metadata) or cluster names,
 * unless the operator allows it with HUB_BROWSER_ALLOW_PRIVATE=1.
 */
export function isPrivateAddress(address: string): boolean {
  const v = address.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateAddress(mapped[1]!);
  if (isIP(v) === 4) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || a >= 224
    );
  }
  if (isIP(v) === 6) return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || /^ff/.test(v);
  return false;
}

export function isInternalName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".svc") || h.includes(".svc.") || h.endsWith(".cluster.local") || !h.includes(".") && isIP(h) === 0;
}

/** Throws a short reason when the page may not be opened. */
export async function assertPublicUrl(raw: string, allowPrivate = false): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("주소 형식이 올바르지 않습니다.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("http 또는 https 주소만 열 수 있습니다.");
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error("내부 주소는 열 수 없습니다.");
    return;
  }
  if (isInternalName(host)) throw new Error("내부 주소는 열 수 없습니다.");
  const found = await lookup(host, { all: true }).catch(() => []);
  if (found.some((a) => isPrivateAddress(a.address))) throw new Error("내부 주소로 연결되는 이름은 열 수 없습니다.");
}
