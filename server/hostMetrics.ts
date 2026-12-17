import { metrics } from "./metrics.js";

export interface HostMetricHost {
  id?: unknown;
  status?: unknown;
  health?: { drops?: number };
}

/**
 * Per-host metric series follow the manager's current host list: removing or stopping a host deletes
 * both its online gauge and cumulative drops counter, so host churn cannot grow cardinality forever.
 * If a host connection is recreated (restore/reconnect) and its drop count goes down, the counter
 * series is reset to the new connection's count.
 */
const knownHosts = new Set<string>();
const lastDrops = new Map<string, number>();

export function trackHostMetrics(host: HostMetricHost): void {
  const id = typeof host.id === "string" ? host.id : "";
  if (!id) return;
  knownHosts.add(id);
  if (host.status === "disabled") metrics.hostOnline.remove({ host: id });
  else metrics.hostOnline.set(host.status === "online" ? 1 : 0, { host: id });
  const drops = host.health?.drops ?? 0;
  const previous = lastDrops.get(id);
  if (previous === undefined) {
    lastDrops.set(id, drops);
    if (drops > 0) metrics.hostDrops.inc({ host: id }, drops);
  } else if (drops > previous) {
    metrics.hostDrops.inc({ host: id }, drops - previous);
    lastDrops.set(id, drops);
  } else if (drops < previous) {
    metrics.hostDrops.remove({ host: id });
    if (drops > 0) metrics.hostDrops.inc({ host: id }, drops);
    lastDrops.set(id, drops);
  }
}

export function forgetHostMetrics(hostId: string): void {
  if (!hostId) return;
  metrics.hostOnline.remove({ host: hostId });
  metrics.hostDrops.remove({ host: hostId });
  lastDrops.delete(hostId);
  knownHosts.delete(hostId);
}

/** Reconciles series with the manager's current hosts, pruning removed hosts and resetting stale drops. */
export function reconcileHostMetrics(hosts: readonly HostMetricHost[]): void {
  const present = new Set<string>();
  for (const host of hosts) {
    const id = typeof host.id === "string" ? host.id : "";
    if (!id) continue;
    present.add(id);
    trackHostMetrics(host);
  }
  for (const id of [...knownHosts]) if (!present.has(id)) forgetHostMetrics(id);
}
