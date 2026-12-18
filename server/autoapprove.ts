import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { HostManager } from "./hostManager.js";
import type { AgentView } from "./views.js";
import type { BoardStore } from "./boards.js";
import type { AuditLog } from "./audit.js";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";
import {
  hasPathTraversal,
  hasUnsafeShellChars,
  isShellTool,
  normalizeCommandSpaces,
  requestInputOf,
  ruleToolOf,
  validateCommandPrefix,
  type CommandPrefixIssue,
} from "../shared/autoApprovePolicy.js";

export { isShellTool } from "../shared/autoApprovePolicy.js";

/**
 * Hub-side auto-approve rules for tool permission requests. Off unless the user adds a rule.
 *
 * Only `kind: "tool"` requests are considered; plans, questions and mode changes always wait for
 * a person. A rule with a command prefix only matches shell tools, and only commands without
 * chaining, pipes, redirection, substitution or `..` path traversal, so "npm test" never approves
 * "npm test && rm -rf ~". A prefix is not an argument sandbox: approved flags/arguments after the
 * prefix are still chosen by the agent, so only use prefixes for commands whose arguments are safe.
 */
export interface AutoRule {
  id: string;
  enabled: boolean;
  scope: { type: "all" } | { type: "group"; id: string } | { type: "agent"; hostId: string; agentId: string };
  /** Exact tool name as the provider reports it, for example "Read", "Bash", "WebFetch". */
  tool: string;
  /** Optional: only shell commands that start with this text (whole words; a trailing "/" covers a folder). */
  commandPrefix?: string;
  createdAt: string;
}

export interface AutoLogEntry {
  at: string;
  ruleId: string;
  hostId: string;
  agentId: string;
  agentTitle: string | null;
  tool: string;
  summary: string;
}

export interface AutoApproverOptions {
  /** Maximum attempts per pending permission (transient failures are retried until this cap). */
  maxAttempts?: number;
  /** First retry delay; doubles per attempt up to retryMaxMs. */
  retryBaseMs?: number;
  retryMaxMs?: number;
  /** A hanging daemon RPC is treated as a failed attempt after this long (a timeout is not retried automatically). */
  requestTimeoutMs?: number;
  /** Bound on approved handled entries no longer pending (insertion-order eviction); pending entries are kept. */
  handledLimit?: number;
  /** Clock for deterministic tests. */
  now?: () => number;
  /** Shared restore gate so rule/log mutations drain before a restore imports data. */
  gate?: RestoreGate;
}

type Request = { id: string; kind?: string; name?: string; input?: Record<string, unknown>; detail?: unknown };

export const autoRuleScopeSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("all") }),
  z.object({ type: z.literal("group"), id: z.string().min(1).max(100) }),
  z.object({ type: z.literal("agent"), hostId: z.string().min(1).max(100), agentId: z.string().min(1).max(200) }),
]);

export const autoRuleSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean(),
  scope: autoRuleScopeSchema,
  tool: z.string().min(1).max(100),
  commandPrefix: z.string().max(200).optional(),
  createdAt: z.string().min(1),
});

export const autoLogEntrySchema = z.object({
  at: z.string().min(1),
  ruleId: z.string().min(1),
  hostId: z.string().min(1),
  agentId: z.string().min(1),
  agentTitle: z.string().nullable(),
  tool: z.string(),
  summary: z.string(),
});

const addRuleSchema = z.object({
  scope: autoRuleScopeSchema,
  tool: z.string().min(1).max(100),
  commandPrefix: z.string().max(200).optional(),
  enabled: z.boolean().optional(),
});

const updateRuleSchema = z.object({ enabled: z.boolean().optional() });

const LOG_LIMIT = 200;

const badRequest = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`).join("; ");
}

/** Message from arbitrary thrown values, including strings, plain objects and objects with throwing getters. */
export function formatError(error: unknown): string {
  try {
    if (error instanceof Error) return error.message || error.name;
    if (typeof error === "string") return error;
    if (error && typeof error === "object" && "message" in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === "string") return message;
    }
    return String(error);
  } catch {
    return "non-printable error";
  }
}

function commandPrefixError(issue: CommandPrefixIssue): Error {
  switch (issue) {
    case "unsafe-characters":
      return badRequest("명령 접두어에 ; & | $ > < 같은 기호는 쓸 수 없습니다.");
    case "path-traversal":
      return badRequest("명령 접두어에 .. 경로 구간은 쓸 수 없습니다.");
    case "empty":
      return badRequest("명령 접두어가 비어 있습니다.");
    case "too-long":
      return badRequest("명령 접두어는 200자 이하여야 합니다.");
    case "invalid":
      return badRequest("명령 접두어에 쓸 수 없는 문자가 있습니다.");
  }
}

function normalizeCommandPrefix(raw: string): string {
  if (typeof raw !== "string") throw badRequest("명령 접두어는 문자열이어야 합니다.");
  const result = validateCommandPrefix(raw);
  if (!result.ok) throw commandPrefixError(result.issue);
  return result.prefix;
}

function cloneScope(scope: AutoRule["scope"]): AutoRule["scope"] {
  if (scope.type === "all") return { type: "all" };
  if (scope.type === "group") return { ...scope };
  if (scope.type === "agent") return { ...scope };
  throw new Error(`Unknown auto-approve rule scope type: ${String((scope as { type?: unknown }).type)}`);
}

function cloneRule(rule: AutoRule): AutoRule {
  return keepLegacy(rule, { ...rule, scope: cloneScope(rule.scope) });
}

function cloneRules(rules: AutoRule[]): AutoRule[] {
  return rules.map(cloneRule);
}

/**
 * The tools the hub treated as shell before v0.21.0. A rule saved back then without a command
 * prefix for a tool that only later counted as shell (Kiro's "execute") was valid and approved that
 * tool's every request. Such stored rules keep working as they did; new ones need a prefix.
 */
const OLD_SHELL_TOOLS = new Set(["Bash", "bash", "shell", "Shell", "exec_command", "run_shell_command", "terminal"]);
export function isLegacyAnyCommandRule(rule: Pick<AutoRule, "tool" | "commandPrefix">): boolean {
  return !rule.commandPrefix && isShellTool(rule.tool) && !OLD_SHELL_TOOLS.has(rule.tool);
}
/** Rules loaded from storage that keep the old any-command behavior (never a rule made now). */
const legacyRules = new WeakSet<AutoRule>();
const keepLegacy = (from: AutoRule, to: AutoRule): AutoRule => (legacyRules.has(from) && legacyRules.add(to), to);

/** Validates a rule and enforces the prefix/shell-tool invariants. Throws a 400-tagged Error. */
function buildRule(raw: z.infer<typeof autoRuleSchema>, stored = false): AutoRule {
  const tool = raw.tool.trim();
  if (!tool || tool.length > 100) throw badRequest("도구 이름은 1~100자여야 합니다.");
  const prefix = raw.commandPrefix === undefined ? undefined : normalizeCommandPrefix(raw.commandPrefix);
  if (isShellTool(tool) && prefix === undefined && !(stored && isLegacyAnyCommandRule({ tool }))) throw badRequest("셸 명령은 명령 접두어를 정해야 합니다.");
  if (!isShellTool(tool) && prefix !== undefined) throw badRequest("명령 접두어는 셸 도구에만 붙일 수 있습니다.");
  return {
    id: raw.id,
    enabled: raw.enabled,
    scope: cloneScope(raw.scope),
    tool,
    ...(prefix !== undefined ? { commandPrefix: prefix } : {}),
    createdAt: raw.createdAt,
  };
}

/**
 * Structural validation only (backup restore accepts legacy records that the current policy would
 * reject). Policy invariants are checked by validateAutoRule / AutoApprover load.
 */
export function validateAutoRuleStructure(value: unknown): AutoRule {
  const parsed = autoRuleSchema.safeParse(value);
  if (!parsed.success) throw new Error(issueText(parsed.error));
  return {
    id: parsed.data.id,
    enabled: parsed.data.enabled,
    scope: cloneScope(parsed.data.scope),
    tool: parsed.data.tool,
    ...(parsed.data.commandPrefix !== undefined ? { commandPrefix: parsed.data.commandPrefix } : {}),
    createdAt: parsed.data.createdAt,
  };
}

function parseStoredRule(value: unknown): AutoRule {
  const rule = buildRule(validateAutoRuleStructure(value), true);
  if (isLegacyAnyCommandRule(rule)) legacyRules.add(rule);
  return rule;
}

export function validateAutoLogEntry(value: unknown): AutoLogEntry {
  const parsed = autoLogEntrySchema.safeParse(value);
  if (!parsed.success) throw new Error(issueText(parsed.error));
  return { ...parsed.data };
}

export function validateAutoRule(value: unknown): AutoRule {
  return parseStoredRule(value);
}

export function commandOf(input: Record<string, unknown> | undefined): string | null {
  const v = input?.command ?? input?.cmd;
  // Keep the raw command: trimming before validation would hide trailing newlines/tabs.
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return (v as string[]).join(" ");
  return null;
}

function shellCommandProblem(command: string): string | null {
  if (!command.trim()) return "empty";
  if (hasUnsafeShellChars(command)) return "unsafe characters";
  if (hasPathTraversal(command)) return "path traversal";
  return null;
}

/** True when `rule` covers this request, ignoring scope. */
export function ruleMatches(rule: AutoRule, request: Request): boolean {
  if (!rule || !rule.enabled || !request || request.kind !== "tool" || typeof request.name !== "string" || !request.name) return false;
  const hasPrefix = typeof rule.commandPrefix === "string" && rule.commandPrefix.length > 0;
  // A rule saved before "execute" etc. counted as shell: approves that tool as it always did. Only
  // for requests really named so: Kiro's "Running: <command>" never matched it and still does not.
  if (!hasPrefix && legacyRules.has(rule) && isLegacyAnyCommandRule(rule) && request.name === rule.tool) return true;
  // Kiro's shell requests ("Running: git status") are its "execute" tool, for prefix rules.
  const input = requestInputOf(request);
  const name = ruleToolOf(request.name, input);
  if (name !== rule.tool) return false;
  if (!hasPrefix) {
    // Unknown shell-like tools must not match broadly just because their name is not in the set.
    if (isShellTool(name)) return false;
    if (commandOf(input) !== null) return false;
    return true;
  }
  if (!isShellTool(name)) return false;
  if (hasUnsafeShellChars(rule.commandPrefix!) || hasPathTraversal(rule.commandPrefix!)) return false;
  const command = commandOf(input);
  if (!command || shellCommandProblem(command)) return false;
  const prefix = normalizeCommandSpaces(rule.commandPrefix!);
  if (!prefix) return false;
  const normalized = normalizeCommandSpaces(command);
  // Whole words, or everything under a directory when the prefix ends with "/".
  return normalized === prefix || normalized.startsWith(prefix + " ") || (prefix.endsWith("/") && normalized.startsWith(prefix));
}

class RequestTimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RequestTimeoutError(message)), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function statusOf(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const value = (error as { statusCode?: unknown; status?: unknown }).statusCode ?? (error as { status?: unknown }).status;
  if (typeof value === "number" && Number.isInteger(value)) return value;
  const response = (error as { response?: unknown }).response;
  if (response && typeof response === "object") {
    const nested = (response as { status?: unknown; statusCode?: unknown }).status ?? (response as { statusCode?: unknown }).statusCode;
    if (typeof nested === "number" && Number.isInteger(nested)) return nested;
  }
  return null;
}

function isPermanentFailure(error: unknown): boolean {
  const status = statusOf(error);
  if (status !== null) {
    if (status === 408 || status === 425 || status === 429 || status >= 500) return false;
    if (status >= 400 && status < 500) return true;
  }
  return /not found|unknown request|no such request|already (?:resolved|answered|responded)|no longer (?:pending|exists)|does not exist|request (?:expired|closed|cancelled|canceled|rejected)|permission denied|forbidden|invalid request|unsupported/i.test(
    formatError(error),
  );
}

interface HandledEntry {
  state: "in-flight" | "approved" | "failed" | "retry";
  attempts: number;
  nextAttemptAt: number;
  /** Whether the request was present in its agent's latest pending snapshot. */
  pending: boolean;
}

interface RetryTimer {
  timer: NodeJS.Timeout;
  hostId: string;
  agentId: string;
  requestId: string;
}

export class AutoApprover {
  private rules: AutoRule[] = [];
  private log: AutoLogEntry[] = [];
  private readonly handled = new Map<string, HandledEntry>();
  private readonly retryTimers = new Map<string, RetryTimer>();
  /** Bumped on reload so completions from before a restore cannot mutate restored state/logs. */
  private generation = 0;
  private started = false;
  private stopped = false;
  private detach: (() => void) | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private rulesQueue: Promise<void> = Promise.resolve();
  private logQueue: Promise<void> = Promise.resolve();
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly requestTimeoutMs: number;
  private readonly handledLimit: number;
  private readonly now: () => number;
  private readonly gate: RestoreGate;

  constructor(
    private readonly storage: Storage,
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
    private readonly warn: (msg: string, extra?: object) => void,
    options: AutoApproverOptions = {},
    private readonly audit?: AuditLog,
  ) {
    this.maxAttempts = options.maxAttempts ?? 4;
    this.retryBaseMs = options.retryBaseMs ?? 1000;
    this.retryMaxMs = options.retryMaxMs ?? 30_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.handledLimit = options.handledLimit ?? 5000;
    this.now = options.now ?? (() => Date.now());
    this.gate = options.gate ?? new RestoreGate();
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) throw new RangeError("maxAttempts must be a positive integer");
    if (!Number.isFinite(this.retryBaseMs) || this.retryBaseMs < 0) throw new RangeError("retryBaseMs must be >= 0");
    if (!Number.isFinite(this.retryMaxMs) || this.retryMaxMs < this.retryBaseMs) throw new RangeError("retryMaxMs must be >= retryBaseMs");
    if (!Number.isFinite(this.requestTimeoutMs) || this.requestTimeoutMs <= 0) throw new RangeError("requestTimeoutMs must be > 0");
    if (!Number.isInteger(this.handledLimit) || this.handledLimit < 1) throw new RangeError("handledLimit must be a positive integer");
  }

  private warnSafe(msg: string, extra?: object): void {
    try {
      this.warn(msg, extra);
    } catch (error) {
      try {
        console.error(`[auto-approve] ${msg}`, extra, `(warning handler failed: ${formatError(error)})`);
      } catch {
        // Last-resort error reporting failed; nothing else can safely be done here.
      }
    }
  }

  /**
   * One explicit load/sanitize path for stored rules and logs. Structurally malformed records,
   * policy-invalid legacy rules (newly classified shell tools, unsafe characters, path traversal,
   * prefix on a non-shell tool) and duplicate ids are dropped individually with a warning.
   */
  private async loadStoredState(generation: number): Promise<void> {
    const rawRules = await this.storage.get<unknown>("autoApprove");
    const rawLog = await this.storage.get<unknown>("autoApproveLog");
    const rules: AutoRule[] = [];
    if (rawRules !== undefined) {
      if (!Array.isArray(rawRules)) {
        this.warnSafe("auto-approve rules ignored: stored value is not an array", { type: typeof rawRules });
      } else {
        const seen = new Set<string>();
        rawRules.forEach((raw, index) => {
          try {
            const rule = parseStoredRule(raw);
            if (seen.has(rule.id)) throw new Error("duplicate rule id");
            seen.add(rule.id);
            rules.push(rule);
          } catch (error) {
            this.warnSafe("auto-approve rule ignored: invalid stored record", { index, error: formatError(error) });
          }
        });
      }
    }
    const log: AutoLogEntry[] = [];
    if (rawLog !== undefined) {
      if (!Array.isArray(rawLog)) {
        this.warnSafe("auto-approve log ignored: stored value is not an array", { type: typeof rawLog });
      } else {
        rawLog.forEach((raw, index) => {
          try {
            log.push(validateAutoLogEntry(raw));
          } catch (error) {
            this.warnSafe("auto-approve log entry ignored: invalid stored record", { index, error: formatError(error) });
          }
        });
        if (log.length > LOG_LIMIT) {
          const dropped = log.length - LOG_LIMIT;
          log.splice(0, dropped);
          this.warnSafe("auto-approve log trimmed to the newest entries", { dropped, kept: LOG_LIMIT });
        }
      }
    }
    if (generation !== this.generation) return;
    this.rules = rules;
    this.log = log;
  }

  private async loadState(): Promise<void> {
    const generation = ++this.generation;
    this.clearAllRetryTimers();
    this.handled.clear();
    // Let already-started rule/log writes settle; their generation check keeps completions stale-safe.
    await Promise.all([this.rulesQueue, this.logQueue]);
    await this.loadStoredState(generation);
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (!this.started) {
      this.started = true;
      const onAgent = (agent: AgentView) => this.check(agent);
      const onAgents = ({ agents }: { agents: AgentView[] }) => agents.forEach((a) => this.check(a));
      const onBoards = () => this.checkAll();
      this.manager.on("agent", onAgent);
      this.manager.on("agents", onAgents);
      this.manager.on("boards", onBoards);
      this.detach = () => {
        if (typeof this.manager.off === "function") {
          this.manager.off("agent", onAgent);
          this.manager.off("agents", onAgents);
          this.manager.off("boards", onBoards);
        }
      };
    }
    await this.reload();
  }

  /** Stops listeners/retries and waits for in-flight attempts and rule/log writes before storage closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.detach?.();
    this.detach = null;
    this.started = false;
    this.cancelRetries();
    this.clearAllRetryTimers();
    await Promise.all([...this.inFlight]);
    await Promise.all([this.rulesQueue, this.logQueue]);
  }

  /** Invalidates in-flight approvals before the backup import writes restored rules/log. */
  beginRestore(): void {
    this.generation += 1;
  }

  /** Reloads rules/log from storage and clears handled marks and retry timers (used after a restore). */
  async reload(): Promise<void> {
    await this.loadState();
    this.checkAll();
  }

  list(): { rules: AutoRule[]; log: AutoLogEntry[] } {
    return { rules: cloneRules(this.rules), log: [...this.log].reverse().map((entry) => ({ ...entry })) };
  }

  private mutateRules<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.run(() => {
      const run = this.rulesQueue.then(fn);
      this.rulesQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
  }

  private async persistRules(nextRules: AutoRule[], generation: number): Promise<void> {
    // Persist first; only commit in-memory state after the durable write succeeds.
    this.assertCurrentGeneration(generation);
    await commitStorageWrite("auto-approve rule write", () => this.storage.set("autoApprove", cloneRules(nextRules)), (msg, extra) =>
      this.warnSafe(msg, extra),
    );
    this.assertCurrentGeneration(generation);
  }

  private assertCurrentGeneration(generation: number): void {
    if (generation !== this.generation) throw Object.assign(new Error("자동 허용 규칙이 다시 로드되어 변경을 취소했습니다."), { statusCode: 409 });
  }

  async add(input: Omit<AutoRule, "id" | "createdAt" | "enabled"> & { enabled?: boolean }): Promise<AutoRule> {
    return this.mutateRules(async () => {
      const generation = this.generation;
      this.assertCurrentGeneration(generation);
      const parsed = addRuleSchema.safeParse(input);
      if (!parsed.success) throw badRequest(`규칙 형식이 올바르지 않습니다: ${issueText(parsed.error)}`);
      let id: string;
      do id = `r_${randomUUID()}`;
      while (this.rules.some((rule) => rule.id === id));
      const rule = buildRule({
        id,
        enabled: parsed.data.enabled ?? true,
        scope: parsed.data.scope,
        tool: parsed.data.tool,
        ...(parsed.data.commandPrefix !== undefined ? { commandPrefix: parsed.data.commandPrefix } : {}),
        createdAt: new Date().toISOString(),
      });
      const nextRules = [...this.rules, rule];
      await this.persistRules(nextRules, generation);
      this.rules = nextRules;
      this.checkAll();
      return cloneRule(rule);
    });
  }

  /** Returns true only when the stored rule actually changed (no-op updates do not write/audit). */
  async update(id: string, patch: { enabled?: boolean }): Promise<boolean> {
    return this.mutateRules(async () => {
      const generation = this.generation;
      this.assertCurrentGeneration(generation);
      if (typeof id !== "string" || !id) throw badRequest("규칙 id가 올바르지 않습니다.");
      const parsed = updateRuleSchema.safeParse(patch);
      if (!parsed.success) throw badRequest(`규칙 수정 형식이 올바르지 않습니다: ${issueText(parsed.error)}`);
      const index = this.rules.findIndex((rule) => rule.id === id);
      if (index < 0) throw Object.assign(new Error("규칙이 없습니다."), { statusCode: 404 });
      const current = this.rules[index];
      if (parsed.data.enabled === undefined || parsed.data.enabled === current.enabled) return false;
      const nextRule = keepLegacy(current, { ...current, enabled: parsed.data.enabled });
      const nextRules = this.rules.map((rule, i) => (i === index ? nextRule : rule));
      await this.persistRules(nextRules, generation);
      this.rules = nextRules;
      this.reconcileRetries();
      if (this.rules.some((rule) => rule.enabled)) this.checkAll();
      return true;
    });
  }

  /** Returns true only when an existing rule was removed. */
  async remove(id: string): Promise<boolean> {
    return this.mutateRules(async () => {
      const generation = this.generation;
      this.assertCurrentGeneration(generation);
      if (typeof id !== "string" || !id) throw badRequest("규칙 id가 올바르지 않습니다.");
      const nextRules = this.rules.filter((rule) => rule.id !== id);
      if (nextRules.length === this.rules.length) return false;
      await this.persistRules(nextRules, generation);
      this.rules = nextRules;
      this.reconcileRetries();
      if (this.rules.some((rule) => rule.enabled)) this.checkAll();
      return true;
    });
  }

  private checkAll(): void {
    for (const agent of this.manager.agents()) this.check(agent);
  }

  /** Group of an agent the way the dashboard shows it: own mapping, then workspace, then parent. */
  private groupOf(agent: AgentView, depth = 0): string | null {
    const b = this.boards.get();
    const valid = (id: string | undefined) => (id && b.groups.some((g) => g.id === id) ? id : null);
    const own = valid(b.assign[`${agent.hostId}:a:${agent.id}`]);
    if (own) return own;
    const ws = agent.workspaceId ? valid(b.assign[`${agent.hostId}:w:${agent.workspaceId}`]) : null;
    if (ws) return ws;
    if (agent.parentAgentId && depth < 5) {
      const parent = this.manager.agents().find((a) => a.hostId === agent.hostId && a.id === agent.parentAgentId);
      if (parent) return this.groupOf(parent, depth + 1);
    }
    return null;
  }

  private inScope(rule: AutoRule, agent: AgentView): boolean {
    const scope = rule.scope;
    if (!scope || typeof scope !== "object") return false;
    if (scope.type === "all") return true;
    if (scope.type === "agent") return scope.hostId === agent.hostId && scope.agentId === agent.id;
    if (scope.type === "group") return this.groupOf(agent) === scope.id;
    return false;
  }

  private keyOf(agent: { hostId: string; id: string }, request: { id: string }): string {
    return `${agent.hostId}:${agent.id}:${request.id}`;
  }

  private clearRetryTimer(key: string): void {
    const existing = this.retryTimers.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.retryTimers.delete(key);
  }

  private clearAllRetryTimers(): void {
    for (const { timer } of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
  }

  private deleteHandled(key: string): void {
    this.clearRetryTimer(key);
    this.handled.delete(key);
  }

  private cancelRetries(): void {
    for (const [key, entry] of [...this.handled]) if (entry.state === "retry") this.deleteHandled(key);
    for (const key of [...this.retryTimers.keys()]) this.clearRetryTimer(key);
  }

  /**
   * After a rule change, drop retry state only for requests no active matching rule covers.
   * Still-covered retrying requests keep their attempt count, backoff timestamp and timer.
   */
  private reconcileRetries(): void {
    const pending = new Map<string, { agent: AgentView; request: Request }>();
    for (const agent of this.manager.agents()) {
      const requests = Array.isArray(agent.pendingPermissions) ? (agent.pendingPermissions as Request[]) : [];
      for (const request of requests) if (request && typeof request === "object" && typeof request.id === "string" && request.id) pending.set(this.keyOf(agent, request), { agent, request });
    }
    for (const [key, entry] of [...this.handled]) {
      if (entry.state !== "retry") continue;
      const match = pending.get(key);
      const stillMatches = match && this.rules.some((rule) => ruleMatches(rule, match.request) && this.inScope(rule, match.agent));
      if (!stillMatches) this.deleteHandled(key);
      else if (!this.retryTimers.has(key)) this.scheduleRetry(key, match.agent.hostId, match.agent.id, match.request.id, entry);
    }
    for (const key of [...this.retryTimers.keys()]) if (this.handled.get(key)?.state !== "retry") this.clearRetryTimer(key);
  }

  private pruneHandled(agent: AgentView, pending: Request[]): void {
    const prefix = `${agent.hostId}:${agent.id}:`;
    const pendingIds = new Set<string>();
    for (const request of pending) {
      if (request && typeof request === "object" && typeof (request as { id?: unknown }).id === "string" && request.id) pendingIds.add(request.id);
    }
    for (const [key, entry] of this.handled) {
      if (!key.startsWith(prefix)) continue;
      const inPending = pendingIds.has(key.slice(prefix.length));
      entry.pending = inPending;
      if (entry.state === "in-flight") continue;
      if (!inPending) this.deleteHandled(key);
    }
  }

  /** Map iteration is insertion order (not LRU); only completed approvals no longer pending are evicted at the cap. */
  private ensureHandledCapacity(): void {
    if (this.handled.size <= this.handledLimit) return;
    for (const [key, entry] of this.handled) {
      if (this.handled.size <= this.handledLimit) break;
      if (entry.state === "approved" && !entry.pending) this.deleteHandled(key);
    }
  }

  private check(agent: AgentView): void {
    if (this.stopped) return;
    const pending = Array.isArray(agent.pendingPermissions) ? (agent.pendingPermissions as Request[]) : [];
    this.pruneHandled(agent, pending);
    if (!this.rules.some((rule) => rule.enabled) || agent.archivedAt) return;
    for (const request of pending) {
      if (!request || typeof request !== "object" || typeof request.id !== "string" || !request.id) continue;
      const key = this.keyOf(agent, request);
      const existing = this.handled.get(key);
      if (existing && existing.state !== "retry") continue;
      const now = this.now();
      if (existing && now < existing.nextAttemptAt) continue;
      const rule = this.rules.find((candidate) => ruleMatches(candidate, request) && this.inScope(candidate, agent));
      if (!rule) {
        if (existing) this.deleteHandled(key);
        continue;
      }
      let entry: HandledEntry;
      if (existing) {
        this.clearRetryTimer(key);
        existing.state = "in-flight";
        existing.nextAttemptAt = 0;
        entry = existing;
      } else {
        entry = { state: "in-flight", attempts: 0, nextAttemptAt: 0, pending: true };
        this.handled.set(key, entry);
        this.ensureHandledCapacity();
      }
      this.startApproval(agent, request, rule, entry, this.generation);
    }
  }

  private startApproval(agent: AgentView, request: Request, rule: AutoRule, entry: HandledEntry, generation: number): void {
    if (this.stopped) return;
    const key = this.keyOf(agent, request);
    // Track the whole attempt (RPC plus its log commit) as shared restore-gated work so a restore
    // drains it before invalidating the generation/reloading state. Work started while a restore
    // blocks waits for the restored state, then drops out as stale via isCurrentAttempt.
    const attempt = this.gate.run(async () => {
      if (this.stopped || !this.isCurrentAttempt(key, entry, generation)) return;
      await this.runApproval(agent, request, rule, entry, generation);
    });
    this.inFlight.add(attempt);
    void attempt.then(
      () => {
        this.inFlight.delete(attempt);
      },
      (error) => {
        this.inFlight.delete(attempt);
        // runApproval handles its own expected failures; this is a last-resort guard against unhandled rejections.
        if (this.stopped || !this.isCurrentAttempt(key, entry, generation)) return;
        this.clearRetryTimer(key);
        entry.state = "failed";
        entry.attempts = Math.max(entry.attempts, 1);
        this.warnSafe("auto-approve failed unexpectedly", {
          hostId: agent.hostId,
          agentId: agent.id,
          agentTitle: agent.title,
          requestId: request.id,
          ruleId: rule.id,
          error: formatError(error),
        });
        this.ensureHandledCapacity();
      },
    );
  }

  private auditSafe(input: { action: string; actor?: string; detail?: Record<string, unknown> }): void {
    try {
      this.audit?.record(input);
    } catch (error) {
      this.warnSafe("auto-approve audit failed", { action: input.action, error: formatError(error) });
    }
  }

  private async respond(agent: AgentView, request: Request): Promise<void> {
    await this.manager
      .api(agent.hostId)
      .agents.ref(agent.id)
      .respondToPermission({ requestId: request.id, response: { behavior: "allow" } } as never);
  }

  private isCurrentAttempt(key: string, entry: HandledEntry, generation: number): boolean {
    return generation === this.generation && this.handled.get(key) === entry;
  }

  private async runApproval(agent: AgentView, request: Request, rule: AutoRule, entry: HandledEntry, generation: number): Promise<void> {
    const key = this.keyOf(agent, request);
    try {
      await withTimeout(this.respond(agent, request), this.requestTimeoutMs, `auto-approve request timed out after ${this.requestTimeoutMs}ms`);
    } catch (error) {
      if (!this.isCurrentAttempt(key, entry, generation)) return;
      this.approvalFailed(agent, request, rule, entry, error, generation);
      return;
    }
    if (!this.isCurrentAttempt(key, entry, generation)) return;
    this.clearRetryTimer(key);
    entry.state = "approved";
    entry.nextAttemptAt = 0;
    this.ensureHandledCapacity();
    // The permission is already approved; audit is isolated so it can neither skip the log save nor break the response flow.
    this.auditSafe({
      action: "auto_approve.approved",
      actor: "system",
      detail: { ruleId: rule.id, hostId: agent.hostId, agentId: agent.id, agentTitle: agent.title, requestId: request.id, tool: request.name ?? "" },
    });
    try {
      const input = requestInputOf(request);
      const vector = input?.file_path ?? input?.path ?? input?.url ?? "";
      const summary = (commandOf(input) ?? String(vector)).slice(0, 200);
      const line: AutoLogEntry = {
        at: new Date().toISOString(),
        ruleId: rule.id,
        hostId: agent.hostId,
        agentId: agent.id,
        agentTitle: agent.title,
        tool: request.name ?? "",
        summary,
      };
      this.log = [...this.log, line];
      if (this.log.length > LOG_LIMIT) this.log = this.log.slice(-LOG_LIMIT);
      await this.saveLog(generation);
    } catch (error) {
      if (!this.isCurrentAttempt(key, entry, generation)) return;
      // The permission was already approved; keep the handled mark so it is not approved again.
      this.warnSafe("auto-approve log could not be saved", {
        hostId: agent.hostId,
        agentId: agent.id,
        agentTitle: agent.title,
        requestId: request.id,
        ruleId: rule.id,
        error: formatError(error),
      });
    }
  }

  private saveLog(generation: number): Promise<void> {
    // Snapshot before awaiting and serialize writes so a slower earlier save cannot overwrite a newer one.
    const snapshot = this.log.map((entry) => ({ ...entry }));
    return this.gate.run(() => {
      const run = this.logQueue.then(async () => {
        // A restore/reload supersedes any log save started before it.
        if (generation !== this.generation) return;
        await commitStorageWrite("auto-approve log write", () => this.storage.set("autoApproveLog", snapshot), (msg, extra) =>
          this.warnSafe(msg, extra),
        );
      });
      this.logQueue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
  }

  private scheduleRetry(key: string, hostId: string, agentId: string, requestId: string, entry: HandledEntry, generation = this.generation): void {
    if (this.stopped) return;
    this.clearRetryTimer(key);
    const delay = Math.max(0, entry.nextAttemptAt - this.now());
    const timer = setTimeout(() => {
      this.retryTimers.delete(key);
      if (generation !== this.generation) return;
      this.retryDue(key, hostId, agentId, requestId);
    }, delay);
    timer.unref();
    this.retryTimers.set(key, { timer, hostId, agentId, requestId });
  }

  private retryDue(key: string, hostId: string, agentId: string, requestId: string): void {
    if (this.stopped) return;
    const entry = this.handled.get(key);
    if (!entry || entry.state !== "retry") return;
    if (this.now() < entry.nextAttemptAt) {
      this.scheduleRetry(key, hostId, agentId, requestId, entry);
      return;
    }
    const agent = this.manager.agents().find((candidate) => candidate.hostId === hostId && candidate.id === agentId);
    if (!agent) {
      this.deleteHandled(key);
      return;
    }
    this.check(agent);
  }

  private approvalFailed(agent: AgentView, request: Request, rule: AutoRule, entry: HandledEntry, error: unknown, generation: number): void {
    if (this.stopped) return;
    const key = this.keyOf(agent, request);
    this.clearRetryTimer(key);
    entry.attempts += 1;
    // A timed-out RPC may still complete on the daemon; retrying could approve the same request twice.
    // Treat the outcome as unknown and stop retrying automatically (the user can still answer manually).
    const timedOut = error instanceof RequestTimeoutError;
    const permanent = timedOut || isPermanentFailure(error);
    const exhausted = entry.attempts >= this.maxAttempts;
    const ruleActive = this.rules.some((candidate) => candidate.id === rule.id && candidate.enabled);
    const context = {
      hostId: agent.hostId,
      agentId: agent.id,
      agentTitle: agent.title,
      requestId: request.id,
      ruleId: rule.id,
      tool: request.name ?? "",
      attempt: entry.attempts,
      maxAttempts: this.maxAttempts,
      permanent,
      ...(timedOut ? { outcomeUnknown: true } : {}),
      error: formatError(error),
    };
    if (permanent || exhausted || !ruleActive) {
      entry.state = "failed";
      entry.nextAttemptAt = 0;
      this.warnSafe("auto-approve failed", context);
      // Audit only the terminal outcome once, with context; transient retries are not failures yet.
      this.auditSafe({
        action: "auto_approve.failed",
        actor: "system",
        detail: {
          ruleId: rule.id,
          hostId: agent.hostId,
          agentId: agent.id,
          agentTitle: agent.title,
          requestId: request.id,
          tool: request.name ?? "",
          attempt: entry.attempts,
          maxAttempts: this.maxAttempts,
          permanent,
          ...(timedOut ? { outcomeUnknown: true } : {}),
        },
      });
    } else {
      const delay = Math.min(this.retryMaxMs, this.retryBaseMs * 2 ** (entry.attempts - 1));
      entry.state = "retry";
      entry.nextAttemptAt = this.now() + delay;
      if (generation === this.generation) this.scheduleRetry(key, agent.hostId, agent.id, request.id, entry, generation);
      this.warnSafe("auto-approve failed", { ...context, retryInMs: delay });
    }
    this.ensureHandledCapacity();
  }
}
