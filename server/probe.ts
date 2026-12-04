import { createHostClient } from "@getpaseo/client/node";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer-wire";
import { serializeRelayConnectionUri } from "@getpaseo/protocol/daemon-endpoints";
import { describeConnection } from "./store.js";

export type AuthFailure = "password_required" | "incorrect_password";

export type ProbeResult =
  | { ok: true; serverId: string | null; hostname: string | null; version: string | null }
  | { ok: false; code: AuthFailure | "connect_failed" | "invalid_connection"; message: string; detail: string | null };

type Any = Record<string, any>;

export function authFailureOf(error: unknown): AuthFailure | null {
  const reason = (error as Any | null)?.reason;
  return reason === "password_required" || reason === "incorrect_password" ? reason : null;
}

/** Same wording rules as the Paseo app's direct connection dialog. */
export function connectionFailureMessage(error: unknown): string {
  if (authFailureOf(error) === "password_required") return "비밀번호가 필요합니다.";
  if (authFailureOf(error) === "incorrect_password") return "비밀번호가 틀립니다.";
  const raw = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (raw.includes("transport closed") || raw.includes("transport error")) return "연결이 끊겼습니다. 다시 연결하는 중입니다.";
  if (raw.includes("timed out")) return "연결 시간이 초과됐습니다. 주소/포트와 네트워크를 확인하세요.";
  if (raw.includes("econnrefused") || raw.includes("connection refused")) return "연결이 거부됐습니다. 이 주소에서 Paseo 서버가 실행 중인가요?";
  if (raw.includes("enotfound") || raw.includes("unable to resolve host") || raw.includes("eai_again")) return "호스트를 찾을 수 없습니다. 주소를 확인하세요.";
  if (raw.includes("certificate") || raw.includes("tls") || raw.includes("ssl") || raw.includes("wrong version number"))
    return "TLS 오류입니다. SSL은 데몬 앞에 TLS 프록시가 있을 때만 켜세요.";
  if (raw.includes("ehostunreach") || raw.includes("enetunreach") || raw.includes("host is unreachable"))
    return "호스트에 닿을 수 없습니다. 네트워크와 방화벽을 확인하세요.";
  return "연결할 수 없습니다. 주소/포트와 데몬 상태를 확인하세요.";
}

/** Connects once without retrying and reports whether the host accepts us. */
export async function probeConnection(connection: string, timeoutMs = 8000): Promise<ProbeResult> {
  try {
    describeConnection(connection);
  } catch (error) {
    return { ok: false, code: "invalid_connection", message: "연결 주소 형식이 올바르지 않습니다.", detail: (error as Error).message };
  }
  const client: Any = createHostClient(connection, {
    clientId: `agent-hub-web-probe-${Date.now()}`,
    clientType: "hub",
    connectTimeoutMs: timeoutMs,
    reconnect: { enabled: false },
  } as any);
  try {
    await client.connect();
    const info: Any | null = client.getLastServerInfoMessage();
    return {
      ok: true,
      serverId: info?.serverId ?? null,
      hostname: info?.hostname ?? null,
      version: info?.version ?? info?.daemonVersion ?? null,
    };
  } catch (error) {
    const auth = authFailureOf(error);
    return {
      ok: false,
      code: auth ?? "connect_failed",
      message: connectionFailureMessage(error),
      detail: auth ? null : error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      await client.close?.();
    } catch {
      /* already closed */
    }
  }
}

/** Builds a direct connection URI the same way the Paseo app stores it. */
export function buildDirectConnection(input: { host: string; port: number; useTls: boolean; password?: string }): string {
  let host = input.host.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const cut = host.search(/[/?#]/);
  if (cut !== -1) host = host.slice(0, cut);
  let port = input.port;
  const v6 = /^\[([^\]]*)\](?::(\d+))?$/.exec(host);
  const withPort = /^([^:]+):(\d+)$/.exec(host);
  let isIpv6 = false;
  if (v6) {
    host = v6[1] ?? "";
    isIpv6 = true;
    if (v6[2]) port = Number(v6[2]);
  } else if (withPort) {
    host = withPort[1] ?? "";
    port = Number(withPort[2]);
  } else if (host.includes(":")) {
    isIpv6 = true;
  }
  if (!host) throw Object.assign(new Error("호스트를 입력하세요."), { statusCode: 400 });
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error("포트는 1~65535 사이여야 합니다."), { statusCode: 400 });
  const url = new URL(`tcp://${isIpv6 ? `[${host}]` : host}:${port}`);
  if (input.useTls) url.searchParams.set("ssl", "true");
  if (input.password) url.searchParams.set("password", input.password);
  return url.toString();
}

/** Replaces (or removes) the password in a stored URL-style connection string. */
export function withPassword(connection: string, password: string): string {
  // A pairing link (…/#offer=…) becomes a relay:// URI, which can carry the password.
  const offer = connection.includes("#offer=") ? (parseConnectionOfferFromUrl(connection) as any) : null;
  if (offer) return serializeRelayConnectionUri({ offer, ...(password ? { password } : {}) } as any);
  let url: URL;
  try {
    url = new URL(connection);
  } catch {
    throw Object.assign(new Error("이 연결 방식은 비밀번호를 따로 바꿀 수 없습니다. 연결 주소를 새로 입력하세요."), { statusCode: 400 });
  }
  if (password) url.searchParams.set("password", password);
  else url.searchParams.delete("password");
  return url.toString();
}
