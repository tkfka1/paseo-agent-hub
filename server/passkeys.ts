/**
 * Passkeys (WebAuthn): sign in with Face ID / Touch ID / a security key instead of the password.
 * Registered while signed in (Settings → 계정); the server keeps only each passkey's public key.
 * Challenges live in memory for 5 minutes and are used once.
 */
import { randomBytes } from "node:crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import type { Storage } from "./storage.js";

export interface Passkey {
  id: string;
  publicKey: string;
  counter: number;
  transports?: string[];
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** Where passkeys are for: the hub's public address, or a localhost one the browser itself used. */
export function relyingParty(publicUrl: string | null, origin: string | undefined): { rpID: string; origin: string } | null {
  const pick = publicUrl ?? origin ?? "";
  let u: URL;
  try {
    u = new URL(pick);
  } catch {
    return null;
  }
  if (!publicUrl && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
  return { rpID: u.hostname, origin: u.origin };
}

const TTL = 5 * 60_000;

export class Passkeys {
  private list: Passkey[] = [];
  private readonly challenges = new Map<string, number>();
  private userId = "";

  constructor(private readonly storage: Storage) {}

  async load(): Promise<void> {
    this.list = (await this.storage.get<Passkey[]>("passkeys")) ?? [];
    this.userId = (await this.storage.get<string>("passkeyUser")) ?? "";
    if (!this.userId) {
      this.userId = randomBytes(16).toString("base64url");
      await this.storage.set("passkeyUser", this.userId);
    }
  }

  count(): number {
    return this.list.length;
  }

  view(): Array<Omit<Passkey, "publicKey" | "counter">> {
    return this.list.map(({ id, name, createdAt, lastUsedAt, transports }) => ({ id, name, createdAt, lastUsedAt, transports }));
  }

  private remember(challenge: string): void {
    const now = Date.now();
    for (const [c, at] of this.challenges) if (now - at > TTL) this.challenges.delete(c);
    this.challenges.set(challenge, now);
  }

  /** A challenge is good once, within 5 minutes. */
  private take(challenge: string): boolean {
    const at = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    return at !== undefined && Date.now() - at <= TTL;
  }

  async registrationOptions(rp: { rpID: string }, userName: string) {
    const options = await generateRegistrationOptions({
      rpName: "Paseo 에이전트허브",
      rpID: rp.rpID,
      userName,
      userID: new TextEncoder().encode(this.userId),
      attestationType: "none",
      excludeCredentials: this.list.map((p) => ({ id: p.id, transports: p.transports as never })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.remember(options.challenge);
    return options;
  }

  async register(rp: { rpID: string; origin: string }, response: RegistrationResponseJSON, name: string): Promise<Passkey> {
    const challenge = clientChallenge(response.response.clientDataJSON);
    if (!challenge || !this.take(challenge)) throw Object.assign(new Error("시간이 지났습니다. 다시 해 주세요."), { statusCode: 400 });
    const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true });
    if (!v.verified || !v.registrationInfo) throw Object.assign(new Error("패스키를 확인하지 못했습니다."), { statusCode: 400 });
    const c = v.registrationInfo.credential;
    const key: Passkey = {
      id: c.id,
      publicKey: Buffer.from(c.publicKey).toString("base64url"),
      counter: c.counter,
      transports: c.transports,
      name: name.trim().slice(0, 60) || "패스키",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    };
    this.list = [...this.list.filter((p) => p.id !== key.id), key];
    await this.storage.set("passkeys", this.list);
    return key;
  }

  async authenticationOptions(rp: { rpID: string }) {
    // No allowCredentials: the phone offers the passkeys it has for this site (discoverable).
    const options = await generateAuthenticationOptions({ rpID: rp.rpID, userVerification: "required" });
    this.remember(options.challenge);
    return options;
  }

  async authenticate(rp: { rpID: string; origin: string }, response: AuthenticationResponseJSON): Promise<boolean> {
    const challenge = clientChallenge(response.response.clientDataJSON);
    if (!challenge || !this.take(challenge)) return false;
    const key = this.list.find((p) => p.id === response.id);
    if (!key) return false;
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
      credential: { id: key.id, publicKey: Buffer.from(key.publicKey, "base64url"), counter: key.counter, transports: key.transports as never },
    }).catch(() => null);
    if (!v?.verified) return false;
    key.counter = v.authenticationInfo.newCounter;
    key.lastUsedAt = new Date().toISOString();
    await this.storage.set("passkeys", this.list);
    return true;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.list.length;
    this.list = this.list.filter((p) => p.id !== id);
    await this.storage.set("passkeys", this.list);
    return this.list.length < before;
  }
}

/** The challenge the browser signed, read from clientDataJSON (verified again by the library). */
function clientChallenge(clientDataJSON: string): string | null {
  try {
    return JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")).challenge ?? null;
  } catch {
    return null;
  }
}
