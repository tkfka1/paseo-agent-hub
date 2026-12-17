export class ConfigError extends Error {}

export interface LoadConfig {
  token: string;
  baseUrl: string;
  target: string;
  durationSec: number;
  durationMs: number;
  concurrency: number;
  wsClients: number;
  wsPingMs: number;
  maxErrorRate: number;
  maxP95Ms: number;
}

export interface LoadResult {
  target: string;
  durationSec: number;
  elapsedMs: number;
  http: {
    requests: number;
    errors: number;
    errorRate: number;
    bytes: number;
    latencyMs: { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };
  };
  ws: {
    clients: number;
    connected: number;
    answered: number;
    messages: number;
    errors: number;
    attempts: number;
    errorRate: number;
    unexpectedCloses: number;
    pingsSent: number;
    pongs: number;
    missedPings: number;
    connectMs: { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };
    pingRttMs: { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };
  };
  thresholds: { maxErrorRate: number; maxP95Ms: number };
  errorSamples: string[];
  failures?: string[];
}

export function redactUrl(value: string): string;
export function parseConfig(env?: Record<string, string | undefined>): LoadConfig;
export function percentile(values: number[], p: number): number | null;
export function summarize(values: number[]): { count: number; p50: number | null; p95: number | null; p99: number | null; max: number | null };
export function evaluateLoad(result: LoadResult, config: LoadConfig): { failed: boolean; reasons: string[] };
