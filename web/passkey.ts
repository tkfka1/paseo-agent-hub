/**
 * Passkeys in the browser (WebAuthn): turns the server's options into navigator.credentials calls and
 * the results back into JSON. base64url both ways, as the server library uses.
 */
import { request } from "./api";

const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export const passkeysSupported = () => typeof window !== "undefined" && "PublicKeyCredential" in window && !!navigator.credentials;

type Desc = { id: string; type: "public-key"; transports?: string[] };
type RegOptions = { challenge: string; rp: { id?: string; name: string }; user: { id: string; name: string; displayName: string }; pubKeyCredParams: PublicKeyCredentialParameters[]; timeout?: number; excludeCredentials?: Desc[]; authenticatorSelection?: AuthenticatorSelectionCriteria; attestation?: AttestationConveyancePreference };
type AuthOptions = { challenge: string; rpId?: string; timeout?: number; allowCredentials?: Desc[]; userVerification?: UserVerificationRequirement };

const desc = (list?: Desc[]) => list?.map((d) => ({ id: bytes(d.id), type: d.type, transports: d.transports as AuthenticatorTransport[] | undefined }));

/** Face ID (or the device's lock) once, then the passkey is kept on the server under `name`. */
export async function addPasskey(name: string): Promise<void> {
  const o = await request<RegOptions>("POST", "/api/passkeys/register/options", {});
  const cred = (await navigator.credentials.create({
    publicKey: { ...o, challenge: bytes(o.challenge), user: { ...o.user, id: bytes(o.user.id) }, excludeCredentials: desc(o.excludeCredentials) },
  })) as PublicKeyCredential | null;
  if (!cred) throw new Error("취소했습니다.");
  const r = cred.response as AuthenticatorAttestationResponse;
  await request("POST", "/api/passkeys/register", {
    name,
    response: {
      id: cred.id,
      rawId: b64(cred.rawId),
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
      response: { clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject), transports: r.getTransports?.() ?? [] },
    },
  });
}

/** Sign in with a passkey this device has for the hub. */
export async function signInWithPasskey(): Promise<void> {
  const o = await request<AuthOptions>("POST", "/api/passkeys/login/options", {});
  const cred = (await navigator.credentials.get({ publicKey: { ...o, challenge: bytes(o.challenge), allowCredentials: desc(o.allowCredentials) } })) as PublicKeyCredential | null;
  if (!cred) throw new Error("취소했습니다.");
  const r = cred.response as AuthenticatorAssertionResponse;
  await request("POST", "/api/passkeys/login", {
    response: {
      id: cred.id,
      rawId: b64(cred.rawId),
      type: cred.type,
      clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
      response: { clientDataJSON: b64(r.clientDataJSON), authenticatorData: b64(r.authenticatorData), signature: b64(r.signature), userHandle: r.userHandle ? b64(r.userHandle) : undefined },
    },
  });
}

/** A browser's "not allowed" (cancelled, timed out) in words. */
export function passkeyError(e: unknown): string {
  const name = (e as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") return "취소했거나 시간이 지났습니다.";
  if (name === "InvalidStateError") return "이 기기에는 이미 패스키가 있습니다.";
  return (e as Error)?.message ?? String(e);
}
