/**
 * Usage that Paseo does not report, read on each host with the tools' own CLIs (read-only, no model calls):
 * - Kiro: `kiro-cli chat --agent-engine=v2 --no-interactive /usage` (monthly credits).
 * - OpenCode: `opencode stats --days N --json` (tokens and prompts; OpenCode has no plan limit).
 * Same commands as the myai dashboard. Results are cached; a host is asked at most every 30 minutes.
 */
import type { HostConnection } from "./hosts.js";

interface LocalWindow { id: string; label: string; usedPct: number | null; resetsAt: string | null }
interface LocalProvider {
  providerId: string;
  displayName: string;
  status: string;
  planLabel: string | null;
  windows: LocalWindow[];
  balances: [];
  details: Array<{ id: string; label: string; value: string }>;
  error?: string | null;
  /** Something to do about it on the hub (mCodex: sign the account in again). */
  action?: { label: string; href: string };
}
export interface LocalHost { hostId: string; label: string; at: string | null; providers: LocalProvider[]; error?: string }

const DONE = "__HUB_DONE__";
/** What `codex-multi-auth status` says of an account that has to sign in again. */
const LOGIN_RE = "re-?login|sign-?in required|token-invalid|needs login";
/**
 * Only the indexes of the accounts that need signing in again ("0,2"): the whole status JSON is
 * several KB, more than the probe terminal's screen keeps, so it came back cut and unreadable.
 */
const STATUS_JS = `'const{execFileSync:x}=require("child_process");const run=a=>{try{return JSON.parse(x("codex-multi-auth",a,{encoding:"utf8",stdio:["ignore","pipe","ignore"],maxBuffer:1e7}))}catch{return{}}};const st=run(["status","--json"]),po=run(["account","policy","list","--json"]);console.log("login="+(st.accounts||[]).filter(a=>/${LOGIN_RE}/i.test((a.reason||"")+" "+((a.subscription||{}).automaticBlock||""))).map(a=>a.index).join(",")+";paused="+(po.accounts||[]).filter(a=>a.paused).map(a=>a.index-1).join(","))'`;
const KST = 9 * 3600_000;

/** Days back for "today", "this week" (Monday start) and "this month", in Korean time. */
export function periods(now = Date.now()): Array<{ id: string; label: string; days: number }> {
  const d = new Date(now + KST);
  const dow = (d.getUTCDay() + 6) % 7;
  return [
    { id: "today", label: "오늘", days: 0 },
    { id: "week", label: "이번 주", days: dow },
    { id: "month", label: "이번 달", days: d.getUTCDate() - 1 },
  ];
}

export function script(windows: boolean, now = Date.now()): { command: string; args: string[] } {
  const ps = periods(now);
  if (windows) {
    const oc = ps
      .map(
        (p) =>
          `'__OC_${p.id}__'; $s = ((opencode stats --days ${p.days} --json 2>$null) -join '') -replace '\\s',''; ` +
          `if ($s -notmatch '^\\{') { $s = ((opencode stats --days ${p.days} 2>$null) -join ' ') -replace '\\s+',' ' }; $s.Substring(0, [Math]::Min(1500, $s.Length))`,
      )
      .join("; ");
    const body = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      // Box-drawing characters in CLI tables must not be mangled by the console code page.
      "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
      "if (Get-Command kiro-cli) { '__KIRO__'; kiro-cli whoami 2>&1 | Out-String -Width 400; kiro-cli chat --agent-engine=v2 --no-interactive /usage 2>&1 | Out-String -Width 400; '__KIRO_END__' }",
      `if (Get-Command opencode) { ${oc} }`,
      // Codex account pool: base64 so terminal line wrapping cannot break the JSON.
      `if (Get-Command codex-multi-auth) { '__MCODEX__'; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((codex-multi-auth limits --json --refresh 2>$null | Out-String))); '__MCODEX_END__'; '__MCODEX_STATUS__'; $mcL = (@((codex-multi-auth status --json 2>$null | Out-String | ConvertFrom-Json).accounts | Where-Object { ([string]$_.reason + ' ' + [string]$_.subscription.automaticBlock) -match '${LOGIN_RE}' } | ForEach-Object { $_.index }) -join ','); $mcP = (@((codex-multi-auth account policy list --json 2>$null | Out-String | ConvertFrom-Json).accounts | Where-Object { $_.paused } | ForEach-Object { $_.index - 1 }) -join ','); "login=$mcL;paused=$mcP"; '__MCODEX_STATUS_END__' }`,
      `'${DONE}'`,
      "Start-Sleep 300",
    ].join("; ");
    return { command: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-Command", body] };
  }
  const oc = ps
    .map(
      (p) =>
        `echo __OC_${p.id}__; s=$(opencode stats --days ${p.days} --json 2>/dev/null | tr -d ' \\n\\t' | head -c 400); ` +
        `case "$s" in "{"*) echo "$s";; *) opencode stats --days ${p.days} 2>/dev/null | tr -s ' \\n\\t' ' ' | head -c 1500; echo;; esac`,
    )
    .join("; ");
  const body = [
    "if command -v kiro-cli >/dev/null 2>&1; then echo __KIRO__; kiro-cli whoami 2>&1; kiro-cli chat --agent-engine=v2 --no-interactive /usage 2>&1; echo __KIRO_END__; fi",
    `if command -v opencode >/dev/null 2>&1; then ${oc}; fi`,
    // Codex account pool: base64 so terminal line wrapping cannot break the JSON.
    `if command -v codex-multi-auth >/dev/null 2>&1; then echo __MCODEX__; codex-multi-auth limits --json --refresh 2>/dev/null | base64 | tr -d '\\n'; echo; echo __MCODEX_END__; echo __MCODEX_STATUS__; node -e ${STATUS_JS}; echo __MCODEX_STATUS_END__; fi`,
    `echo ${DONE}`,
    "sleep 300",
  ].join("; ");
  return { command: "sh", args: ["-c", body] };
}

const between = (text: string, a: string, b: string | RegExp): string | null => {
  const i = text.lastIndexOf(a);
  if (i < 0) return null;
  const rest = text.slice(i + a.length);
  const j = typeof b === "string" ? rest.indexOf(b) : rest.search(b);
  return j < 0 ? rest : rest.slice(0, j);
};

const maskEmail = (e: string) => e.replace(/^(.{2}).*(@.*)$/, "$1…$2");

/** `Estimated Usage | resets on 2027-01-01 | KIRO POWER` / `Credits (3243.50 of 10000 covered in plan), 32.4%` */
function parseKiro(block: string): LocalProvider {
  const head = block.match(/resets on (\d{4}-\d{2}-\d{2})\s*\|\s*([^\n|]+)/i);
  const planOnly = block.match(/Plan:\s*([^|\n]+?)\s*\|/i);
  const credits = block.match(/Credits \(([\d.,]+) of ([\d.,]+)[^)]*\),\s*([\d.]+)%/i);
  const email = block.match(/Email:\s*(\S+@\S+)/)?.[1];
  const base: LocalProvider = {
    providerId: "kiro",
    displayName: email ? `Kiro (${maskEmail(email)})` : "Kiro",
    status: "ok",
    planLabel: head ? head[2].trim() : planOnly ? planOnly[1].trim() : null,
    windows: [],
    balances: [],
    details: [],
  };
  if (!credits && planOnly)
    return { ...base, status: "not_supported", error: "이 호스트의 kiro-cli는 플랜만 출력하고 크레딧 수치는 출력하지 않습니다." };
  if (!credits) {
    const last = block.split("\n").map((l) => l.trim()).filter((l) => l && !/warning|hide this/i.test(l)).pop();
    return { ...base, status: "error", error: last ? `사용량을 읽지 못했습니다: ${last.slice(0, 160)}` : "사용량을 읽지 못했습니다." };
  }
  const used = Number(credits[1].replace(/,/g, ""));
  const total = Number(credits[2].replace(/,/g, ""));
  return {
    ...base,
    windows: [{ id: "monthly", label: "월간 크레딧", usedPct: Math.min(100, Number(credits[3])), resetsAt: head ? `${head[1]}T00:00:00+09:00` : null }],
    details: [{ id: "left", label: "남은 크레딧", value: `${Math.round(total - used).toLocaleString("ko-KR")} / ${Math.round(total).toLocaleString("ko-KR")}` }],
  };
}

/** "1,234" / "1.2K" / "3.4M" -> number */
function human(v: string | undefined): number {
  if (!v) return 0;
  const m = v.replace(/,/g, "").trim().match(/^([\d.]+)\s?([KMB])?$/i);
  if (!m) return 0;
  return Number(m[1]) * ({ K: 1e3, M: 1e6, B: 1e9 }[(m[2] ?? "").toUpperCase() as "K"] ?? 1);
}

const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n));

/** Head of `opencode stats --json` per period: prompts and tokens (cache reads left out, as in myai). */
function parseOpenCode(text: string, now = Date.now()): LocalProvider | null {
  const details: LocalProvider["details"] = [];
  for (const p of periods(now)) {
    const raw = between(text, `__OC_${p.id}__`, /__OC_|__HUB_DONE__/);
    if (raw == null) continue;
    const s = raw.replace(/\s+/g, "");
    const num = (re: RegExp) => Number(s.match(re)?.[1] ?? 0);
    let prompts: number;
    let tokens: number;
    if (/"tokens"/.test(s)) {
      prompts = num(/"prompts":(\d+)/);
      tokens = num(/"input":(\d+)/) + num(/"output":(\d+)/) + num(/"reasoning":(\d+)/);
    } else {
      // Older OpenCode: a text table ("Messages 12", "Input 1.2M", "Output 34K").
      const t = raw.replace(/\s+/g, " ");
      const cell = (name: string) => human(t.match(new RegExp(`\\b${name}\\s+([\\d.,]+\\s?[KMB]?)\\b`, "i"))?.[1]);
      if (!/\bInput\b/i.test(t)) continue;
      prompts = cell("Messages");
      tokens = cell("Input") + cell("Output");
    }
    details.push({ id: p.id, label: p.label, value: `${fmt(tokens)} 토큰 · 요청 ${prompts}` });
  }
  if (!details.length && !text.includes("__OC_")) return null;
  return {
    providerId: "opencode",
    displayName: "OpenCode",
    status: details.length ? "ok" : "error",
    planLabel: "한도 없음",
    windows: [],
    balances: [],
    details,
    error: details.length ? null : "opencode stats 결과를 읽지 못했습니다.",
  };
}

/**
 * codex-multi-auth (mcodex) account pool: `limits --json` lists every account with its 5-hour
 * (primary) and weekly (secondary) windows. One entry per account, named mCodex (these are mcodex's
 * accounts, not the host's own Codex login, which the daemon reports as Codex).
 */
/** What the probe prints about the accounts: "login=1,2;paused=0" (0-based): the ones to sign in again, and the ones turned off. */
function accountStatesOf(block: string | null): { needsLogin: Set<number>; paused: Set<number> } {
  const line = (block ?? "").split("\n").map((l) => l.trim()).find((l) => /^login=[\d,]*;paused=[\d,]*$/.test(l));
  const set = (v: string) => new Set(v ? v.split(",").map(Number) : []);
  const m = line?.match(/^login=([\d,]*);paused=([\d,]*)$/);
  return { needsLogin: set(m?.[1] ?? ""), paused: set(m?.[2] ?? "") };
}

function parseCodexPool(block: string, states = accountStatesOf(null)): LocalProvider[] {
  let data: { accounts?: Array<Record<string, any>> };
  try {
    data = JSON.parse(Buffer.from(block.replace(/\s+/g, ""), "base64").toString("utf8"));
  } catch {
    return [{ providerId: "mcodex", displayName: "mCodex", status: "error", planLabel: null, windows: [], balances: [], details: [], error: "codex-multi-auth limits 결과를 읽지 못했습니다." }];
  }
  return (data.accounts ?? []).map((a) => {
    const label = String(a.label ?? `Account ${Number(a.index ?? 0) + 1}`);
    const who = label.match(/[\w*.+-]+@[\w*.-]+/)?.[0];
    const name = `${label.match(/^Account \d+/)?.[0] ?? `Account ${Number(a.index ?? 0) + 1}`}${who ? ` (${who})` : ""}`;
    const q = a.quota ?? {};
    const win = (w: Record<string, any> | undefined, id: string, label: string) =>
      w && Number.isFinite(Number(w.usedPercent))
        ? [{ id, label, usedPct: Math.max(0, Math.min(100, Number(w.usedPercent))), resetsAt: w.resetAtMs ? new Date(Number(w.resetAtMs)).toISOString() : null }]
        : [];
    const at = Number.isInteger(a.index) ? a.index : -1;
    // Turned off from the hub: no login is asked for, and its numbers (from before) are not current.
    const off = a.enabled === false || states.paused.has(at);
    const login = !off && states.needsLogin.has(at);
    const ok = !login && (q.status === 200 || q.status === undefined);
    return {
      // mcodex's own account pool: its own provider, not the host's Codex login.
      providerId: "mcodex",
      displayName: `mCodex · ${name}`,
      status: off ? "disabled" : ok ? "ok" : "error",
      planLabel: [q.planType, a.current && !off ? "사용 중" : null, off ? "꺼짐" : null].filter(Boolean).join(" · ") || null,
      windows: [...win(q.primary, "5h", "5시간"), ...win(q.secondary, "weekly", "주간")],
      balances: [],
      details: [],
      // A signed-out account also fails its limits (often 429): say what to do instead.
      error: off ? null : login ? "다시 로그인해야 합니다 (AI 도구 → mCodex → 계정)" : ok ? null : q.status === 429 ? "한도를 다 써서 지금은 쓸 수 없습니다 (HTTP 429)" : `한도 조회 실패 (HTTP ${q.status})`,
      ...(login ? { action: { label: "다시 로그인", href: "#/tools/mcodex" } } : {}),
    };
  });
}

export function parseProbe(text: string, now = Date.now()): LocalProvider[] {
  const out: LocalProvider[] = [];
  const kiro = between(text, "__KIRO__", "__KIRO_END__");
  if (kiro != null) out.push(parseKiro(kiro));
  const oc = parseOpenCode(text, now);
  if (oc) out.push(oc);
  const pool = between(text, "__MCODEX__", "__MCODEX_END__");
  if (pool != null && pool.trim()) out.push(...parseCodexPool(pool, accountStatesOf(between(text, "__MCODEX_STATUS__", "__MCODEX_STATUS_END__"))));
  return out;
}

const EVERY = 30 * 60_000;
const RETRY = 5 * 60_000;
const MIN_REFRESH = 2 * 60_000;

/**
 * Collects in the background, like myai: every host is asked on a fixed cadence (30 minutes, 5 after a
 * failure) and as soon as it connects. Requests only read the cache; a manual refresh may ask again.
 */
export class LocalUsage {
  private readonly cache = new Map<string, { at: number; providers: LocalProvider[]; error?: string }>();
  private readonly running = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly hosts: () => Array<{ id: string; status: string }>,
    private readonly connection: (hostId: string) => HostConnection,
  ) {}

  start(): void {
    this.timer ??= setInterval(() => this.tick(), 60_000);
    this.timer.unref?.();
    this.startTimer ??= setTimeout(() => {
      this.startTimer = null;
      this.tick();
    }, 20_000);
    this.startTimer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
  }

  /** Asks every online host whose numbers are due. */
  tick(): void {
    for (const h of this.hosts()) {
      if (h.status !== "online") continue;
      const conn = this.connection(h.id);
      if (!conn.workspaces.size) continue; // not loaded yet; the probe needs a workspace
      const hit = this.cache.get(h.id);
      const age = hit ? Date.now() - hit.at : Infinity;
      if (age > (hit?.error ? RETRY : EVERY)) void this.refresh(h.id, conn);
    }
  }

  private refresh(hostId: string, conn: HostConnection): Promise<void> {
    const running = this.running.get(hostId);
    if (running) return running;
    const { command, args } = script(conn.isWindows);
    const job: Promise<void> = conn
      .runProbe(command, args, DONE)
      .then((text: string) => void this.cache.set(hostId, { at: Date.now(), providers: parseProbe(text) }))
      .catch((error: unknown) => {
        const prev = this.cache.get(hostId);
        this.cache.set(hostId, { at: Date.now(), providers: prev?.providers ?? [], error: (error as Error).message });
      })
      .finally(() => this.running.delete(hostId));
    this.running.set(hostId, job);
    return job;
  }

  /** Asks the host again now, whatever the age of the last answer (after something changed there, e.g. a login). */
  async refreshNow(hostId: string): Promise<void> {
    await this.refresh(hostId, this.connection(hostId)).catch(() => {});
  }

  /** What was last collected. `force` (the refresh button) asks again if the last answer is over 2 minutes old. */
  async get(hostId: string, label: string, force: boolean): Promise<LocalHost & { pending?: boolean }> {
    const hit = this.cache.get(hostId);
    if (force && (!hit || Date.now() - hit.at > MIN_REFRESH)) await this.refresh(hostId, this.connection(hostId)).catch(() => {});
    const now = this.cache.get(hostId);
    if (!now) return { hostId, label, at: null, providers: [], pending: true };
    return { hostId, label, at: new Date(now.at).toISOString(), providers: now.providers, ...(now.error ? { error: now.error } : {}) };
  }
}
