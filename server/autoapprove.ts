import { randomUUID } from "node:crypto";
import type { HostManager } from "./hostManager.js";
import type { AgentView } from "./views.js";
import type { BoardStore } from "./boards.js";
import type { AuditLog } from "./audit.js";
import type { Storage } from "./storage.js";

/**
 * Hub-side auto-approve rules for tool permission requests. Off unless the user adds a rule.
 *
 * Only `kind: "tool"` requests are considered; plans, questions and mode changes always wait for
 * a person. A rule with a command prefix only matches shell commands without chaining, pipes,
 * redirection or substitution, so "npm test" never approves "npm test && rm -rf ~".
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

type Request = { id: string; kind?: string; name?: string; input?: Record<string, unknown> };

const SHELL_TOOLS = new Set(["Bash", "bash", "shell", "Shell", "exec_command", "run_shell_command", "terminal"]);
const UNSAFE_SHELL = /[;&|`$<>\n\r\\(){}]/;

function commandOf(input: Record<string, unknown> | undefined): string | null {
  const v = input?.command ?? input?.cmd;
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return (v as string[]).join(" ").trim();
  return null;
}

/** True when `rule` covers this request, ignoring scope. */
export function ruleMatches(rule: AutoRule, request: Request): boolean {
  if (!rule.enabled || request.kind !== "tool" || !request.name || request.name !== rule.tool) return false;
  if (!rule.commandPrefix) return !SHELL_TOOLS.has(request.name);
  const command = commandOf(request.input);
  if (!command || UNSAFE_SHELL.test(command)) return false;
  const prefix = rule.commandPrefix.trim().replace(/\s+/g, " ");
  const normalized = command.replace(/\s+/g, " ");
  // Whole words, or everything under a directory when the prefix ends with "/".
  return normalized === prefix || normalized.startsWith(prefix + " ") || (prefix.endsWith("/") && normalized.startsWith(prefix));
}

export class AutoApprover {
  private rules: AutoRule[] = [];
  private log: AutoLogEntry[] = [];
  private readonly handled = new Set<string>();

  constructor(
    private readonly storage: Storage,
    private readonly manager: HostManager,
    private readonly boards: BoardStore,
    private readonly warn: (msg: string, extra?: object) => void,
    private readonly audit?: AuditLog,
  ) {}

  async start(): Promise<void> {
    this.rules = (await this.storage.get<AutoRule[]>("autoApprove")) ?? [];
    this.log = (await this.storage.get<AutoLogEntry[]>("autoApproveLog")) ?? [];
    this.manager.on("agent", (agent: AgentView) => this.check(agent));
    this.manager.on("agents", ({ agents }: { agents: AgentView[] }) => agents.forEach((a) => this.check(a)));
    for (const agent of this.manager.agents()) this.check(agent);
  }

  list(): { rules: AutoRule[]; log: AutoLogEntry[] } {
    return { rules: this.rules.map((r) => ({ ...r })), log: [...this.log].reverse() };
  }

  async add(input: Omit<AutoRule, "id" | "createdAt" | "enabled"> & { enabled?: boolean }): Promise<AutoRule> {
    const rule: AutoRule = { ...input, enabled: input.enabled ?? true, id: `r_${randomUUID().slice(0, 8)}`, createdAt: new Date().toISOString() };
    if (rule.commandPrefix !== undefined) {
      rule.commandPrefix = rule.commandPrefix.trim().replace(/\s+/g, " ");
      if (!rule.commandPrefix || UNSAFE_SHELL.test(rule.commandPrefix))
        throw Object.assign(new Error("명령 접두어에 ; & | $ > < 같은 기호는 쓸 수 없습니다."), { statusCode: 400 });
    }
    if (SHELL_TOOLS.has(rule.tool) && !rule.commandPrefix)
      throw Object.assign(new Error("셸 명령은 명령 접두어를 정해야 합니다."), { statusCode: 400 });
    this.rules.push(rule);
    await this.storage.set("autoApprove", this.rules);
    for (const agent of this.manager.agents()) this.check(agent);
    return rule;
  }

  async update(id: string, patch: { enabled?: boolean }): Promise<void> {
    const rule = this.rules.find((r) => r.id === id);
    if (!rule) throw Object.assign(new Error("규칙이 없습니다."), { statusCode: 404 });
    if (patch.enabled !== undefined) rule.enabled = patch.enabled;
    await this.storage.set("autoApprove", this.rules);
    if (rule.enabled) for (const agent of this.manager.agents()) this.check(agent);
  }

  async remove(id: string): Promise<void> {
    this.rules = this.rules.filter((r) => r.id !== id);
    await this.storage.set("autoApprove", this.rules);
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
    if (rule.scope.type === "all") return true;
    if (rule.scope.type === "agent") return rule.scope.hostId === agent.hostId && rule.scope.agentId === agent.id;
    return this.groupOf(agent) === rule.scope.id;
  }

  private check(agent: AgentView): void {
    if (!this.rules.some((r) => r.enabled) || agent.archivedAt) return;
    for (const request of agent.pendingPermissions as Request[]) {
      const key = `${agent.hostId}:${agent.id}:${request.id}`;
      if (this.handled.has(key)) continue;
      const rule = this.rules.find((r) => ruleMatches(r, request) && this.inScope(r, agent));
      if (!rule) continue;
      this.handled.add(key);
      if (this.handled.size > 5000) this.handled.clear();
      void this.approve(agent, request, rule);
    }
  }

  private async approve(agent: AgentView, request: Request, rule: AutoRule): Promise<void> {
    const key = `${agent.hostId}:${agent.id}:${request.id}`;
    try {
      await this.manager
        .api(agent.hostId)
        .agents.ref(agent.id)
        .respondToPermission({ requestId: request.id, response: { behavior: "allow" } } as never);
    } catch (error) {
      // The permission is still pending, so let a later agent event try again.
      this.handled.delete(key);
      this.warn("auto-approve failed", { error: (error as Error).message });
      this.audit?.record({
        action: "auto_approve.failed",
        actor: "system",
        detail: { ruleId: rule.id, hostId: agent.hostId, agentId: agent.id, tool: request.name ?? "", error: (error as Error).message },
      });
      return;
    }
    try {
      const summary = (commandOf(request.input) ?? String(request.input?.file_path ?? request.input?.path ?? request.input?.url ?? "")).slice(0, 200);
      this.log.push({ at: new Date().toISOString(), ruleId: rule.id, hostId: agent.hostId, agentId: agent.id, agentTitle: agent.title, tool: request.name ?? "", summary });
      if (this.log.length > 200) this.log = this.log.slice(-200);
      this.audit?.record({
        action: "auto_approve.approved",
        actor: "system",
        detail: { ruleId: rule.id, hostId: agent.hostId, agentId: agent.id, tool: request.name ?? "", summary },
      });
      await this.storage.set("autoApproveLog", this.log);
    } catch (error) {
      // The permission was already approved; keep the handled mark so it is not approved again.
      this.warn("auto-approve log could not be saved", { error: (error as Error).message });
    }
  }
}
