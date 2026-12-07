import { useEffect, useState } from "react";
import { api, type UsageHost, type UsageProvider, type UsageWindow } from "./api";

export const usedOf = (w: UsageWindow): number | null => w.usedPct ?? (w.remainingPct != null ? 100 - w.remainingPct : null);

/** A card that says nothing useful: no limits at all (e.g. a plan with 0 premium requests). */
export function isEmptyPlan(p: UsageProvider): boolean {
  if (p.error) return false;
  const zeroBalance = p.balances.length > 0 && p.balances.every((b) => (b.limit ?? 0) === 0 && (b.remaining ?? 0) === 0);
  const zeroDetail = p.details.some((d) => /^0\s*\/\s*0$/.test(d.value.trim()));
  return (!p.windows.length && !p.balances.length) || zeroBalance || zeroDetail;
}

const listeners = new Set<(h: UsageHost[]) => void>();
let cache: { at: number; hosts: UsageHost[] } | null = null;
let inflight: Promise<UsageHost[]> | null = null;

export function loadUsage(refresh = false): Promise<UsageHost[]> {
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
