/**
 * Paseo's release notes, read from its public GitHub releases and kept in memory for 30 minutes.
 * If GitHub cannot be reached, the last copy is served (marked stale) instead of an error.
 */
export interface PaseoRelease {
  tag: string;
  version: string;
  date: string;
  body: string;
  url: string;
}
export interface PaseoNotes {
  latest: string | null;
  releases: PaseoRelease[];
  fetchedAt: string | null;
  stale: boolean;
  error: string | null;
}

const TTL_MS = 30 * 60_000;
const SOURCE = "https://api.github.com/repos/getpaseo/paseo/releases?per_page=30";
let cache: { at: number; value: PaseoNotes } | null = null;

export function parseReleases(raw: unknown): PaseoRelease[] {
  if (!Array.isArray(raw)) return [];
  const out: PaseoRelease[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || r.draft || r.prerelease || typeof r.tag_name !== "string") continue;
    const tag = r.tag_name;
    out.push({
      tag,
      version: tag.replace(/^v/, ""),
      date: typeof r.published_at === "string" ? r.published_at : "",
      body: typeof r.body === "string" ? r.body.slice(0, 60_000) : "",
      url: typeof r.html_url === "string" ? r.html_url : `https://github.com/getpaseo/paseo/releases/tag/${tag}`,
    });
  }
  return out;
}

export async function paseoNotes(fetchFn: typeof fetch = fetch, now = Date.now()): Promise<PaseoNotes> {
  if (cache && now - cache.at < TTL_MS) return cache.value;
  try {
    const res = await fetchFn(SOURCE, { headers: { accept: "application/vnd.github+json", "user-agent": "paseo-agent-hub" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const releases = parseReleases(await res.json());
    const value: PaseoNotes = { latest: releases[0]?.version ?? null, releases, fetchedAt: new Date(now).toISOString(), stale: false, error: null };
    cache = { at: now, value };
    return value;
  } catch (e) {
    const error = (e as Error).message;
    if (cache) return { ...cache.value, stale: true, error };
    return { latest: null, releases: [], fetchedAt: null, stale: false, error };
  }
}

/** True when `a` is an older version than `b` (plain numeric x.y.z). */
export function olderThan(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const n = (v: string) => v.replace(/^v/, "").split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}
