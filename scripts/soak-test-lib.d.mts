export class ConfigError extends Error {}
export class MetricsError extends Error {}

export interface SoakConfig {
  durationSec: number;
  durationMs: number;
  concurrency: number;
  wsClients: number;
  maxHeapGrowthMb: number;
  maxRssGrowthMb: number;
  maxFdGrowth: number;
}

export interface MetricsSample {
  rss: number;
  heap: number;
  ws: number;
}

export interface ParseMetricsOptions {
  allowAbsentWs?: boolean;
}

export interface LingerCloseInfo {
  closed: boolean;
  opened: boolean;
  code: number | null;
  reason: string;
  clean: boolean;
  afterOpenMs: number | null;
  closedAt: number | null;
  closedBeforeHubExit: boolean | null;
  error: string | null;
  terminateError: string | null;
}

export interface LingerSocketWatch {
  opened: Promise<{ openedAt: number }>;
  waitClosed(waitMs: number): Promise<Record<string, unknown> | null>;
  terminate(): boolean;
  detach(): void;
  readonly openedAt: number | null;
  readonly closeInfo: { at: number; code: number | null; reason: string; clean: boolean; afterOpen: boolean; afterOpenMs?: number } | null;
  readonly error: string | null;
  readonly terminateError: string | null;
  readonly detached: boolean;
}

export interface SoakResult {
  durationSec: number;
  elapsedMs: number;
  traffic: {
    httpRequests: number;
    httpErrors: number;
    httpBytes: number;
    wsClients: number;
    wsConnected: number;
    wsAnswered: number;
    wsPings: number;
    wsPongs: number;
    wsMissedPings: number;
    wsErrors: number;
    wsUnexpectedCloses: number;
    wsConnectTimeouts: number;
    wsCloseTimeouts: number;
  };
  memory: {
    heapBeforeMb: number;
    heapAfterMb: number;
    heapGrowthMb: number;
    rssBeforeMb: number;
    rssAfterMb: number;
    rssGrowthMb: number;
  };
  wsOpenAfterClose: number;
  fdBefore: number;
  fdAfter: number;
  fdGrowth: number;
  thresholds: { maxHeapGrowthMb: number; maxRssGrowthMb: number; maxFdGrowth: number };
  samples: Array<{ atMs: number; heapMb: number; rssMb: number; ws: number }>;
  sampling: { count: number; errors: number; errorSamples: string[] };
  errorSamples: string[];
  /** True when the shutdown linger WebSocket closed; null/absent for HTTP-only (wsClients=0) runs. */
  lingerClosed?: boolean | null;
  lingerClose?: LingerCloseInfo | null;
  failures?: string[];
}

export function parseConfig(env?: Record<string, string | undefined>): SoakConfig;
export const CLEARED_HUB_ENV: readonly string[];
export function buildChildEnv(options: {
  env?: Record<string, string | undefined>;
  port: number;
  dataDir: string;
  webDir: string;
  token: string;
}): Record<string, string>;
export function parseMetrics(text: string, options?: ParseMetricsOptions): MetricsSample;
export function watchLingerSocket(
  ws: {
    on(event: string, listener: (...args: any[]) => void): unknown;
    removeListener?(event: string, listener: (...args: any[]) => void): unknown;
    off?(event: string, listener: (...args: any[]) => void): unknown;
    terminate(): void;
  },
  options: { timeoutMs: number; now?: () => number },
): LingerSocketWatch;
export function evaluateSoak(result: SoakResult, config: SoakConfig): { failed: boolean; reasons: string[] };
