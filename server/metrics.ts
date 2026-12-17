/** Tiny dependency-free Prometheus text metrics. Labels stay low-cardinality (route patterns, ids). */
type Labels = Record<string, string>;

/**
 * Prometheus label escaping only permits `\\`, `\"` and `\n`. CR is normalized to the `\n` escape and
 * any other control characters are replaced with spaces so rendered text stays valid and cannot
 * smuggle lines or terminal controls. Label values (including empty strings) are kept distinct.
 */
const escapeLabel = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\n")
    .replace(/"/g, '\\"')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ");
const copyLabels = (labels: Labels): Labels => {
  const copy: Labels = {};
  for (const [key, value] of Object.entries(labels)) copy[key] = String(value);
  return copy;
};
const labelKey = (labels: Labels) =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
    .join(",");
const formatLabels = (labels: Labels) => {
  const key = labelKey(labels);
  return key ? `{${key}}` : "";
};

function finite(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new RangeError(`${name} must be a finite number`);
}
function nonNegativeFinite(value: number, name: string): void {
  finite(value, name);
  if (value < 0) throw new RangeError(`${name} must be non-negative`);
}

/** Counter increments must be finite and non-negative; fractional samples are allowed (Prometheus values are floats). */
export class Counter {
  private readonly series = new Map<string, { labels: Labels; value: number }>();
  inc(labels: Labels = {}, amount = 1): void {
    nonNegativeFinite(amount, "counter increment");
    const key = labelKey(labels);
    const entry = this.series.get(key);
    if (entry) entry.value += amount;
    else this.series.set(key, { labels: copyLabels(labels), value: amount });
  }
  get(labels: Labels = {}): number {
    return this.series.get(labelKey(labels))?.value ?? 0;
  }
  remove(labels: Labels = {}): void {
    this.series.delete(labelKey(labels));
  }
  reset(): void {
    this.series.clear();
  }
  render(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} counter`];
    for (const { labels, value } of [...this.series.values()].sort((a, b) => labelKey(a.labels).localeCompare(labelKey(b.labels)))) {
      lines.push(`${name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

/** Gauges may be negative or fractional; values and inc/dec amounts must be finite. */
export class Gauge {
  private readonly series = new Map<string, { labels: Labels; value: number }>();
  set(value: number, labels: Labels = {}): void {
    finite(value, "gauge value");
    this.series.set(labelKey(labels), { labels: copyLabels(labels), value });
  }
  inc(labels: Labels = {}, amount = 1): void {
    nonNegativeFinite(amount, "gauge increment");
    this.set(this.get(labels) + amount, labels);
  }
  dec(labels: Labels = {}, amount = 1): void {
    nonNegativeFinite(amount, "gauge decrement");
    this.set(this.get(labels) - amount, labels);
  }
  get(labels: Labels = {}): number {
    return this.series.get(labelKey(labels))?.value ?? 0;
  }
  remove(labels: Labels = {}): void {
    this.series.delete(labelKey(labels));
  }
  reset(): void {
    this.series.clear();
  }
  render(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`];
    for (const { labels, value } of [...this.series.values()].sort((a, b) => labelKey(a.labels).localeCompare(labelKey(b.labels)))) {
      lines.push(`${name}${formatLabels(labels)} ${value}`);
    }
    return lines;
  }
}

export class Histogram {
  private readonly bounds: number[];
  private readonly series = new Map<string, { labels: Labels; buckets: number[]; sum: number; count: number }>();
  constructor(bounds: number[] = [0.005, 0.02, 0.1, 0.5, 2, 10]) {
    const copy = [...bounds];
    for (let i = 0; i < copy.length; i++) {
      if (!Number.isFinite(copy[i])) throw new RangeError("histogram bounds must be finite");
      if (i > 0 && copy[i] <= copy[i - 1]) throw new RangeError("histogram bounds must be strictly ascending");
    }
    this.bounds = copy;
  }
  observe(value: number, labels: Labels = {}): void {
    finite(value, "histogram observation");
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { labels: copyLabels(labels), buckets: Array.from({ length: this.bounds.length + 1 }, () => 0), sum: 0, count: 0 };
      this.series.set(key, entry);
    }
    entry.count += 1;
    entry.sum += value;
    for (let i = 0; i < this.bounds.length; i++) if (value <= this.bounds[i]) entry.buckets[i] += 1;
    entry.buckets[this.bounds.length] += 1;
  }
  remove(labels: Labels = {}): void {
    this.series.delete(labelKey(labels));
  }
  reset(): void {
    this.series.clear();
  }
  render(name: string, help: string): string[] {
    const lines = [`# HELP ${name} ${help}`, `# TYPE ${name} histogram`];
    for (const { labels, buckets, sum, count } of [...this.series.values()].sort((a, b) => labelKey(a.labels).localeCompare(labelKey(b.labels)))) {
      for (let i = 0; i < this.bounds.length; i++) lines.push(`${name}_bucket${formatLabels({ ...labels, le: String(this.bounds[i]) })} ${buckets[i]}`);
      lines.push(`${name}_bucket${formatLabels({ ...labels, le: "+Inf" })} ${buckets[this.bounds.length]}`);
      lines.push(`${name}_sum${formatLabels(labels)} ${sum}`);
      lines.push(`${name}_count${formatLabels(labels)} ${count}`);
    }
    return lines;
  }
}

export const metrics = {
  httpRequests: new Counter(),
  httpDuration: new Histogram(),
  wsConnections: new Gauge(),
  hostOnline: new Gauge(),
  hostDrops: new Counter(),
  uploads: new Counter(),
};

export function resetMetrics(): void {
  for (const metric of Object.values(metrics)) metric.reset();
}

/** Prometheus text exposition (0.0.4). Protected by the hub's /api auth when served by index.ts. */
export function renderMetrics(): string {
  const memory = process.memoryUsage();
  const lines = [
    ...metrics.httpRequests.render("hub_http_requests_total", "HTTP responses by method, route and status"),
    ...metrics.httpDuration.render("hub_http_request_duration_seconds", "HTTP response time in seconds"),
    ...metrics.wsConnections.render("hub_ws_connections", "Open live-update WebSocket connections (/api/ws)"),
    ...metrics.hostOnline.render("hub_host_online", "1 while a host connection is online, otherwise 0 (disabled hosts are not exported)"),
    ...metrics.hostDrops.render("hub_host_drops_total", "Observed drops of a host connection"),
    ...metrics.uploads.render("hub_uploads_total", "Chat file uploads by result"),
    "# HELP hub_process_uptime_seconds Process uptime in seconds",
    "# TYPE hub_process_uptime_seconds gauge",
    `hub_process_uptime_seconds ${process.uptime()}`,
    "# HELP hub_process_memory_rss_bytes Resident set size in bytes",
    "# TYPE hub_process_memory_rss_bytes gauge",
    `hub_process_memory_rss_bytes ${memory.rss}`,
    "# HELP hub_process_memory_heap_used_bytes V8 heap used in bytes",
    "# TYPE hub_process_memory_heap_used_bytes gauge",
    `hub_process_memory_heap_used_bytes ${memory.heapUsed}`,
  ];
  return `${lines.join("\n")}\n`;
}
