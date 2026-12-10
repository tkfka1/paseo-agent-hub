/**
 * The parts of the Paseo daemon's replies the hub reads. The SDK types most of these loosely, so each
 * is written down here once (only the fields the hub uses, all optional because older daemons omit some).
 */
import type { AgentView, WorkspaceView } from "./views.js";

export interface DaemonStatus {
  version?: string | null;
  startedAt?: string | null;
  relay?: { enabled?: boolean } | null;
  tailscale?: { state?: string | null } | null;
  providers?: Array<{ provider: string; available?: boolean }>;
}
export interface ProviderInstallation {
  installation?: { inspection?: { version?: string | null } | null; canUpdate?: boolean } | null;
}
export interface UpdateCheck {
  status?: string;
  versions?: string[];
}
export interface ProviderControls {
  controls?: Array<{ type?: string; key?: string; label?: string; description?: string | null }>;
}
export interface UsageReport {
  sourceId: string;
  sourceLabel?: string;
  account?: { label?: string } | null;
  report?: UsageBody | null;
  lastSuccessful?: { report?: UsageBody | null } | null;
  successfulAt?: string | null;
  fetchedAt?: string | null;
}
export interface UsageBody {
  status?: string;
  planLabel?: string | null;
  windows?: unknown[];
  balances?: unknown[];
  details?: unknown[];
  error?: string | null;
  problem?: { kind?: string; detail?: string } | null;
}
export interface DirectoryListing {
  path?: string;
  entries?: unknown[];
}
export interface FileRead {
  bytes: Uint8Array;
  mime?: string;
  size?: number;
  kind?: string;
}
export interface TerminalCreated {
  terminal?: { id?: string } | null;
  error?: string;
}
export interface TimelineEntry {
  timestamp?: string;
  item?: { type?: string; text?: string; name?: string; images?: Array<{ path?: string }> };
}
export interface TimelinePage {
  entries?: TimelineEntry[];
  hasOlder?: boolean;
}

export interface SubagentRaw {
  id: string;
  parentSubagentId?: string | null;
  provider: string;
  title: string | null;
  description: string | null;
  subtitle?: string | null;
  status: "running" | "completed" | "failed" | "canceled";
  createdAt: string;
  updatedAt: string;
  cwd?: string | null;
}
export interface SubagentTimelineRaw {
  rows?: Array<{ item: unknown; timestamp: string; seq: number }>;
  hasOlder?: boolean;
  error?: string | null;
}

/** The daemon calls the hub makes directly on its client. */
export interface RawClient {
  getDaemonStatus(): Promise<DaemonStatus>;
  inspectProviderInstallation(provider: string): Promise<ProviderInstallation>;
  checkProviderUpdates(provider?: string): Promise<{ updateCheck?: UpdateCheck | null } | null>;
  updateProvider(provider?: string): Promise<unknown>;
  updateDaemon(): Promise<unknown>;
  restartServer(reason: string): Promise<unknown>;
  listProviderControls(args: { provider: string; cwd: string }): Promise<ProviderControls>;
  listUsageReports?(args: { forceRefresh: boolean }): Promise<{ reports?: UsageReport[] }>;
  listProviderUsage(): Promise<{ providers?: unknown[] }>;
  listDirectory(cwd: string, path: string): Promise<DirectoryListing>;
  readFile(dir: string, path: string, encoding: undefined, maxBytes: number, timeoutMs: number): Promise<FileRead>;
  createTerminal(cwd: string, name: string, shell: undefined, options: Record<string, unknown>): Promise<TerminalCreated>;
  captureTerminal(id: string, options: { start: number; stripAnsi: boolean }): Promise<{ lines?: string[] }>;
  killTerminal(id: string): Promise<unknown>;
  listProviderSubagents(parentAgentId: string): Promise<{ subagents?: SubagentRaw[] }>;
  fetchProviderSubagentTimeline(parentAgentId: string, subagentId: string, options: { direction: "tail"; limit: number }): Promise<SubagentTimelineRaw>;
}

/** What the operations in hostOps.ts need from a host connection. */
export interface HostRef {
  raw: RawClient;
  agents: Map<string, AgentView>;
  workspaces: Map<string, WorkspaceView>;
  isWindows: boolean;
}
