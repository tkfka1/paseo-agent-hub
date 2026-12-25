/**
 * Why a model another host has is missing on this one, and what to update. A model needs a Paseo
 * that knows it and a tool (Claude Code, …) new enough to run it. The hub does not have Paseo's model
 * list, but the hosts that do have the model show how new those two must be: the lowest versions
 * among the hosts that have it. A host older than that needs the update (a newer one may need it
 * too; this is the safe version to ask for). Nothing is said when no update would explain it: the
 * lists of some tools differ from host to host on their own (OpenCode's free models, per account).
 */
export interface HintHost {
  hostId: string;
  label: string;
  /** The host's Paseo version. */
  paseo: string | null;
  /** The host's version of each tool, by provider id. */
  tools: Record<string, string | null>;
  /** The models the host lists, by provider id, newest first. */
  models: Record<string, Array<{ id: string; label: string }>>;
}

export interface ModelHint {
  hostId: string;
  provider: string;
  /** What this host lacks and others have (newest first, at most `max`). */
  missing: Array<{ id: string; label: string }>;
  /** Paseo version to update to, when this host's is older than the hosts that have the models. */
  paseo: string | null;
  /** The tool's version to update to, when this host's is older. */
  tool: string | null;
}

const parts = (v: string) => v.replace(/^v/, "").split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
export function older(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

function lowest(versions: Array<string | null>): string | null {
  const known = versions.filter((v): v is string => Boolean(v));
  return known.length ? known.reduce((lo, v) => (older(v, lo) ? v : lo)) : null;
}

export function modelHints(hosts: HintHost[], max = 3): ModelHint[] {
  const out: ModelHint[] = [];
  for (const h of hosts) {
    for (const provider of Object.keys(h.models)) {
      const own = new Set(h.models[provider].map((m) => m.id));
      const missing = new Map<string, { label: string; owners: HintHost[] }>();
      for (const other of hosts) {
        if (other === h) continue;
        for (const m of other.models[provider] ?? []) {
          if (own.has(m.id)) continue;
          const hit = missing.get(m.id) ?? { label: m.label, owners: [] };
          hit.owners.push(other);
          missing.set(m.id, hit);
        }
      }
      if (!missing.size) continue;
      // The newest the others list come first in their lists: keep that order.
      const order = hosts.flatMap((o) => (o === h ? [] : (o.models[provider] ?? []).map((m) => m.id)));
      const ids = [...missing.keys()].sort((a, b) => order.indexOf(a) - order.indexOf(b)).slice(0, max);
      const owners = [...new Set(ids.flatMap((id) => missing.get(id)!.owners))];
      const wantPaseo = lowest(owners.map((o) => o.paseo));
      const wantTool = lowest(owners.map((o) => o.tools[provider] ?? null));
      const paseo = older(h.paseo, wantPaseo) ? wantPaseo : null;
      const tool = older(h.tools[provider], wantTool) ? wantTool : null;
      if (!paseo && !tool) continue;
      out.push({ hostId: h.hostId, provider, missing: ids.map((id) => ({ id, label: missing.get(id)!.label })), paseo, tool });
    }
  }
  return out;
}
