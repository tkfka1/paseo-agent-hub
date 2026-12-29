/**
 * The AI tools a host can have (Claude Code, Codex, …): what the hub knows about installing them,
 * and the rows the 'AI 도구' page shows for a host. The hub installs only what is listed here, with
 * commands written here: the browser sends a tool's id, never a command.
 */
import { loginOf } from "./logins.js";
import { nativeOf, type NativeCheck } from "./nativeTools.js";
import { olderThan } from "./patchnotes.js";

export interface ToolDef {
  /** Paseo's provider id. */
  id: string;
  label: string;
  /** The npm package that installs it (`npm install -g`). */
  npm: string;
  /** Where its own install page is. */
  docs: string;
  /**
   * A wrapper around another provider (mCodex around Codex): the host has it as a provider of its own
   * configuration, and its version is the package's, not the program it starts. The host's updater
   * would only update the program inside, so the package is updated with npm.
   */
  wrapper?: {
    /** The provider that has to be there first. */
    needs: string;
    /** Prints the package's version. */
    versionCommand: string;
    /** What the host's Paseo configuration gets so it knows the provider. */
    provider: Record<string, unknown>;
    /** What to tell after installing it. */
    after: string;
  };
}

export const TOOLS: ToolDef[] = [
  { id: "claude", label: "Claude Code", npm: "@anthropic-ai/claude-code", docs: "https://code.claude.com/docs/en/setup" },
  { id: "codex", label: "Codex", npm: "@openai/codex", docs: "https://developers.openai.com/codex/cli" },
  { id: "opencode", label: "OpenCode", npm: "opencode-ai", docs: "https://opencode.ai/docs/" },
  { id: "copilot", label: "GitHub Copilot", npm: "@github/copilot", docs: "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli" },
  { id: "pi", label: "Pi", npm: "@mariozechner/pi-coding-agent", docs: "https://pi.dev/docs/latest/quickstart" },
  { id: "omp", label: "Oh My Pi", npm: "@oh-my-pi/pi-coding-agent", docs: "https://github.com/can1357/oh-my-pi#install" },
  { id: "qwen-code", label: "Qwen Code", npm: "@qwen-code/qwen-code", docs: "https://github.com/QwenLM/qwen-code" },
  {
    id: "mcodex",
    label: "mCodex",
    npm: "codex-multi-auth",
    docs: "https://www.npmjs.com/package/codex-multi-auth",
    wrapper: {
      needs: "codex",
      versionCommand: "codex-multi-auth --version",
      provider: { extends: "codex", label: "mCodex", description: "Codex via codex-multi-auth", command: ["mcodex"], enabled: true },
      after: "설치했습니다. 계정 등록은 호스트에서 codex-multi-auth로 직접 해야 합니다.",
    },
  },
];

/** Names of providers the hub shows but cannot install. */
const OTHER_LABELS: Record<string, string> = { antigravity: "Antigravity", grok: "Grok", kiro: "Kiro", muse: "Muse", mcodex: "mcodex" };

export const toolOf = (id: string): ToolDef | undefined => TOOLS.find((t) => t.id === id);

/** The line that installs a tool, as it is run (and shown before it is run). */
export const installCommand = (t: ToolDef): string => `npm install -g ${t.npm}`;
/** The line that brings a tool to its newest version when the host's own updater cannot. */
export const updateCommand = (t: ToolDef): string => `npm install -g ${t.npm}@latest`;

/** "v2.4.2", "2.1.336 (Claude Code)", "codex-cli 0.174.0" -> "2.4.2" / "2.1.336" / "0.174.0". */
export function versionOf(label: string | null | undefined): string | null {
  return label?.match(/\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?/)?.[0] ?? null;
}

export type UpdateState = "available" | "current" | "unknown";

export interface JobView {
  id: string;
  hostId: string;
  tool: string;
  kind: "install" | "update" | "login";
  status: "running" | "succeeded" | "failed";
  /** The last of what the install printed. */
  output: string;
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
  /** A sign-in job: what the page shows (the link, the code) and the terminal it can attach to. */
  login?: {
    mode: "device" | "paste" | "terminal";
    url: string | null;
    code: string | null;
    /** The tool waits for something typed. */
    waiting: boolean;
    /** The tool refused: it is signed in already. */
    signedIn: boolean;
    terminalId: string | null;
    hint: string | null;
    label: string;
  };
}

export interface ToolRow {
  id: string;
  label: string;
  installed: boolean;
  version: string | null;
  /** The newest version, when known (the host's own check, or npm's). */
  latest: string | null;
  update: UpdateState;
  /** Who updates it: Paseo on the host (its own updater), or the hub with npm; null when it cannot be done from here. */
  /** "native": the tool updates itself (server/nativeTools.ts). */
  updateVia: "daemon" | "npm" | "native" | null;
  canInstall: boolean;
  /** The hub can sign this tool in (see logins.ts): installed, and it has a login command. */
  canLogin: boolean;
  /** Why something cannot be done yet (a wrapper needs its program first), or null. */
  note: string | null;
  /** The line shown before installing or updating, so nobody runs what they have not seen. */
  installLine: string | null;
  updateLine: string | null;
  docs: string | null;
  job: JobView | null;
}

export interface HostProvider {
  provider: string;
  available: boolean;
  version: string | null;
  canUpdate: boolean;
}
export interface CheckResult {
  status: "current" | "available" | "unknown" | "error";
  versions?: string[];
}

/**
 * The rows for one host: every provider it reports, the ones the hub knows first (in the catalog's
 * order). `checks` are the hosts' own answers to "is there a newer version"; `npmLatest` is npm's
 * newest version of a tool's package, used when the host cannot say.
 */
export function buildRows(providers: HostProvider[], checks: Map<string, CheckResult>, npmLatest: Map<string, string>, jobs: Map<string, JobView>, packageVersions: Map<string, string> = new Map(), nativeChecks: Map<string, NativeCheck> = new Map()): ToolRow[] {
  const known = TOOLS.map((t) => t.id);
  const order = (id: string) => (known.includes(id) ? known.indexOf(id) : known.length);
  const have = (id: string) => providers.find((p) => p.provider === id)?.available === true;
  // A wrapper the host has not been told about is still something to install.
  const all = [...providers, ...TOOLS.filter((t) => t.wrapper && !providers.some((p) => p.provider === t.id)).map((t): HostProvider => ({ provider: t.id, available: false, version: null, canUpdate: false }))];
  return all
    .sort((a, b) => order(a.provider) - order(b.provider) || a.provider.localeCompare(b.provider))
    .map((p): ToolRow => {
      const def = toolOf(p.provider);
      const wrapper = def?.wrapper;
      // A wrapper's own version is its package's: the host reports the program inside it.
      const native = nativeOf(p.provider);
      const nat = native ? nativeChecks.get(p.provider) : undefined;
      const version = wrapper ? (packageVersions.get(p.provider) ?? null) : (nat?.version ?? versionOf(p.version));
      const check = wrapper ? undefined : checks.get(p.provider);
      const updateVia: ToolRow["updateVia"] = p.available ? (wrapper ? "npm" : p.canUpdate ? "daemon" : native ? "native" : def ? "npm" : null) : null;
      let latest: string | null = null;
      let update: UpdateState = "unknown";
      if (p.available && check && check.status !== "error" && check.status !== "unknown") {
        update = check.status === "available" ? "available" : "current";
        latest = check.status === "available" ? (check.versions?.[0] ?? null) : version;
      } else if (p.available && native && nat && nat.available !== null) {
        // The tool's own answer (Kiro, Grok).
        update = nat.available ? "available" : "current";
        latest = nat.latest ?? version;
      } else if (p.available && def && version && npmLatest.has(def.npm)) {
        latest = npmLatest.get(def.npm)!;
        update = olderThan(version, latest) ? "available" : "current";
      }
      const missingNeed = wrapper && !p.available && !have(wrapper.needs) ? wrapper.needs : null;
      return {
        id: p.provider,
        label: def?.label ?? OTHER_LABELS[p.provider] ?? p.provider,
        installed: p.available,
        version,
        latest,
        update,
        updateVia,
        canInstall: !p.available && Boolean(def) && !missingNeed,
        canLogin: p.available && Boolean(loginOf(p.provider)),
        note: missingNeed ? `${toolOf(missingNeed)?.label ?? missingNeed}가 먼저 있어야 합니다` : null,
        installLine: def ? installCommand(def) : null,
        updateLine: wrapper ? updateCommand(def) : p.canUpdate ? "호스트의 업데이트 기능으로" : native ? native.update : def ? updateCommand(def) : null,
        docs: def?.docs ?? null,
        job: jobs.get(p.provider) ?? null,
      };
    });
}
