import { useEffect, useState } from "react";
import { api, type UsageHost, type UsageProvider, type UsageWindow } from "./api";

export const usedOf = (w: UsageWindow): number | null => w.usedPct ?? (w.remainingPct != null ? 100 - w.remainingPct : null);

/** A card that says nothing useful: no limits at all (e.g. a plan with 0 premium requests). */
export function isEmptyPlan(p: UsageProvider): boolean {
  // "Not fetched yet" with nothing to show is hidden with the empty ones.
  if (p.error === "아직 조회 안 됨" && !p.windows.length && !p.balances.length) return true;
  if (p.error) return false;
  const zeroBalance = p.balances.length > 0 && p.balances.every((b) => (b.limit ?? 0) === 0 && (b.remaining ?? 0) === 0);
  const zeroDetail = p.details.some((d) => /^0\s*\/\s*0$/.test(d.value.trim()));
  return (!p.windows.length && !p.balances.length) || zeroBalance || zeroDetail;
}

const listeners = new Set<(h: UsageHost[]) => void>();
let cache: { at: number; hosts: UsageHost[] } | null = null;
let inflight: Promise<UsageHost[]> | null = null;

function loadUsage(refresh = false): Promise<UsageHost[]> {
  if (!refresh && cache && Date.now() - cache.at < 60_000) return Promise.resolve(cache.hosts);
  inflight ??= api
    .usage(refresh)
    .then((r) => {
      cache = { at: Date.now(), hosts: r.hosts };
      listeners.forEach((l) => l(r.hosts));
      return r.hosts;
    })
    .finally(() => (inflight = null));
  return inflight;
}

/** Usage shared by the page and the sidebar; refreshed every `everyMs` while mounted. */
export function useUsage(everyMs = 120_000): { hosts: UsageHost[] | null; at: number | null; refresh: () => Promise<unknown> } {
  const [hosts, setHosts] = useState<UsageHost[] | null>(cache?.hosts ?? null);
  const [at, setAt] = useState<number | null>(cache?.at ?? null);
  useEffect(() => {
    const on = (h: UsageHost[]) => (setHosts(h), setAt(cache?.at ?? Date.now()));
    listeners.add(on);
    void loadUsage().catch(() => {});
    const t = setInterval(() => void loadUsage(true).catch(() => {}), everyMs);
    return () => {
      listeners.delete(on);
      clearInterval(t);
    };
  }, [everyMs]);
  return { hosts, at, refresh: () => loadUsage(true) };
}

/**
 * The same account logged in on several hosts shows the same limits everywhere. Two cards are one
 * account when the provider matches and either the account (e-mail) matches, or — with no account
 * shown or only a masked one — every limit matches too (used %, and reset time to the minute).
 * Cards without limits (OpenCode's per-machine token counts) are never merged.
 */
export function accountKey(p: UsageProvider): string | null {
  const m = p.displayName.match(/\(([^()]*)\)\s*$/);
  const account = m?.[1].trim() ?? "";
  const limits = p.windows
    .map((w) => `${w.label}=${Math.round(usedOf(w) ?? -1)}@${(w.resetsAt ?? "").slice(0, 16)}`)
    .sort()
    .join(";");
  const masked = /[…*]/.test(account);
  if (account && !masked) return `${p.providerId}|${p.displayName.replace(/\s*\([^()]*\)\s*$/, "")}|${account.toLowerCase()}`;
  if (!limits) return null;
  return `${p.providerId}|${p.displayName.replace(/\s*\([^()]*\)\s*$/, "")}|${account}|${limits}`;
}

export type MergedProvider = UsageProvider & { alsoOn?: string[] };
export type MergedHost = UsageHost & { providers: MergedProvider[]; merged?: number };

/** Keeps each account once (on the first host that has it) and lists the other hosts beside it. */
export function mergeAccounts<H extends UsageHost>(hosts: H[]): Array<H & MergedHost> {
  const seen = new Map<string, MergedProvider>();
  return hosts.map((h) => {
    const providers: MergedProvider[] = [];
    let merged = 0;
    for (const p of h.providers) {
      const key = accountKey(p);
      const first = key ? seen.get(key) : undefined;
      if (first) {
        first.alsoOn = [...(first.alsoOn ?? []), h.label];
        merged++;
        continue;
      }
      const copy: MergedProvider = { ...p };
      if (key) seen.set(key, copy);
      providers.push(copy);
    }
    return { ...h, providers, merged };
  });
}
