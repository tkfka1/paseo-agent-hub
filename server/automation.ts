/**
 * Small hub-side automations:
 *  - 사용량 경고: when an account passes a usage threshold, a push notification and a note to the
 *    favorites' controllers (once per account and limit window).
 *  - 예약 보내기: messages sent to an agent at a time of day on chosen weekdays (or once).
 *  - 지시 모음: saved prompts the browser offers in the message box.
 * Everything is stored under the key "automation".
 */
import { randomUUID } from "node:crypto";
import type { HostManager } from "./hostManager.js";
import type { Storage } from "./storage.js";

type Any = Record<string, any>;

export interface Schedule {
  id: string;
  enabled: boolean;
  /** `${hostId}:${agentId}` */
  agent: string;
  text: string;
  /** "HH:MM", hub time zone below. */
  time: string;
  /** 0 = Sunday … 6 = Saturday; empty = every day. Ignored with `once`. */
  days: number[];
  /** A single date "YYYY-MM-DD" instead of repeating. */
  once?: string | null;
  mode: "queue" | "steer" | "interrupt";
  lastRun?: string | null;
  lastResult?: string | null;
}
export interface Snippet {
  id: string;
  title: string;
  text: string;
}
export interface AutomationConfig {
  usageAlert: { enabled: boolean; threshold: number };
  schedules: Schedule[];
  snippets: Snippet[];
  /** IANA zone for schedules. */
  timeZone: string;
}
const DEFAULT_AUTOMATION: AutomationConfig = {
  usageAlert: { enabled: true, threshold: 90 },
  schedules: [],
  snippets: [],
  timeZone: "Asia/Seoul",
};
const KEY = "automation";
const SENT_KEY = "automation-sent";

/** Local date, time and weekday in a time zone. */
export function zoned(now: Date, timeZone: string): { date: string; time: string; day: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}`, day };
}

/** Should this schedule run in the minute `now` (it has not run in this minute yet)? */
export function isDue(s: Schedule, now: Date, timeZone: string): boolean {
  if (!s.enabled || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s.time)) return false;
  const z = zoned(now, timeZone);
  if (z.time !== s.time) return false;
  if (s.once) {
    if (s.once !== z.date) return false;
  } else if (s.days.length && !s.days.includes(z.day)) return false;
  const stamp = `${z.date} ${z.time}`;
  return s.lastRun !== stamp;
}

/** One usage limit worth a warning: `${account}|${window}` → used %, reset time. */
interface UsageHit {
  key: string;
  label: string;
  used: number;
  resetsAt: string | null;
}

/** Limits at or over `threshold` in usage hosts (`/api/usage` + `/api/usage/local` shapes). Same account on several hosts counts once. */
export function usageHits(hosts: Array<{ label: string; providers: Any[] }>, threshold: number): UsageHit[] {
  const out = new Map<string, UsageHit>();
  for (const h of hosts)
    for (const p of h.providers ?? [])
      for (const w of p.windows ?? []) {
        const used = w.usedPct ?? (w.remainingPct != null ? 100 - w.remainingPct : null);
        if (used == null || used < threshold) continue;
        const account = String(p.displayName ?? p.providerId);
        const key = `${p.providerId}|${account}|${w.label}`;
        if (!out.has(key)) out.set(key, { key, label: `${account} · ${w.label}`, used: Math.round(used), resetsAt: w.resetsAt ?? null });
      }
  return [...out.values()];
}

export class Automation {
  private config: AutomationConfig = structuredClone(DEFAULT_AUTOMATION);
  /** Usage warnings already sent: key → the reset time they were for (warn again after a reset). */
  private sent: Record<string, string> = {};
  private timer: NodeJS.Timeout | null = null;
  private usageTimer: NodeJS.Timeout | null = null;
  private usageFirstTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(
    private readonly storage: Storage,
    private readonly manager: HostManager,
    private readonly hooks: {
      /** Every host's usage, Paseo and local, as the usage page shows it. */
      usage: () => Promise<Array<{ label: string; providers: Any[] }>>;
      push: (payload: { title: string; body: string; url: string; tag: string }) => Promise<unknown>;
      onChange: () => void;
      log: (msg: string, extra?: object) => void;
    },
  ) {}

  async load(): Promise<void> {
    const saved = await this.storage.get<Partial<AutomationConfig>>(KEY);
    this.config = { ...structuredClone(DEFAULT_AUTOMATION), ...(saved ?? {}) };
    const { enabled, threshold } = { ...DEFAULT_AUTOMATION.usageAlert, ...(saved?.usageAlert ?? {}) };
    this.config.usageAlert = { enabled, threshold };
    this.sent = (await this.storage.get<Record<string, string>>(SENT_KEY)) ?? {};
  }

  /** Clears in-memory config/sent and re-reads storage, then tells browsers (used after a restore). */
  async reload(): Promise<void> {
    await this.load();
    this.hooks.onChange();
  }

  get(): AutomationConfig {
    return structuredClone(this.config);
  }

  async set(patch: Partial<AutomationConfig>): Promise<AutomationConfig> {
    this.config = { ...this.config, ...patch };
    // New schedules get an id; keep what ran.
    this.config.schedules = this.config.schedules.map((s) => ({ ...s, id: s.id || randomUUID().slice(0, 8) }));
    this.config.snippets = this.config.snippets.map((s) => ({ ...s, id: s.id || randomUUID().slice(0, 8) }));
    await this.save();
    return this.get();
  }

  private async save(): Promise<void> {
    await this.storage.set(KEY, this.config);
    this.hooks.onChange();
  }

  private track(task: Promise<unknown>): void {
    const guarded = task
      .then(() => undefined)
      .catch((error) => {
        try {
          this.hooks.log("automation task failed", { error: (error as Error)?.message ?? String(error) });
        } catch {
          // Logging must not create another unhandled rejection.
        }
      })
      .finally(() => {
        this.inFlight.delete(guarded);
      });
    this.inFlight.add(guarded);
  }

  start(): void {
    this.stopped = false;
    this.stopTimers();
    // Check schedules at the start of every minute; usage every 5 minutes.
    const tick = () => {
      if (this.stopped) return;
      this.track(this.runSchedules(new Date()));
      this.timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 200);
      this.timer.unref();
    };
    this.timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 200);
    this.timer.unref();
    this.usageTimer = setInterval(() => {
      if (!this.stopped) this.track(this.checkUsage());
    }, 5 * 60_000);
    this.usageTimer.unref();
    this.usageFirstTimer = setTimeout(() => {
      this.usageFirstTimer = null;
      if (!this.stopped) this.track(this.checkUsage());
    }, 60_000);
    this.usageFirstTimer.unref();
  }

  private stopTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = null;
    if (this.usageFirstTimer) clearTimeout(this.usageFirstTimer);
    this.usageFirstTimer = null;
  }

  /** Stops scheduled work and waits for background tasks already running before storage closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stopTimers();
    await Promise.all([...this.inFlight]);
  }

  async runSchedules(now: Date): Promise<number> {
    let ran = 0;
    for (const s of this.config.schedules) {
      if (!isDue(s, now, this.config.timeZone)) continue;
      const z = zoned(now, this.config.timeZone);
      s.lastRun = `${z.date} ${z.time}`;
      const i = s.agent.indexOf(":");
      try {
        await this.manager.connection(s.agent.slice(0, i)).send(s.agent.slice(i + 1), s.text, { activeTurnBehavior: s.mode });
        s.lastResult = "보냄";
      } catch (e) {
        s.lastResult = `실패: ${(e as Error).message}`;
        this.hooks.log("schedule failed", { id: s.id, error: (e as Error).message });
      }
      if (s.once) s.enabled = false;
      ran++;
    }
    if (ran) await this.save();
    return ran;
  }

  async checkUsage(): Promise<UsageHit[]> {
    const a = this.config.usageAlert;
    if (!a.enabled) return [];
    let hosts: Array<{ label: string; providers: Any[] }>;
    try {
      hosts = await this.hooks.usage();
    } catch {
      return [];
    }
    // A reset time that moves by seconds between reads is the same window: compare to the hour.
    const windowOf = (h: UsageHit) => (h.resetsAt ? h.resetsAt.slice(0, 13) : "-");
    const fresh = usageHits(hosts, a.threshold).filter((h) => (this.sent[h.key] ?? "").slice(0, 13) !== windowOf(h));
    if (!fresh.length) return [];
    for (const h of fresh) this.sent[h.key] = windowOf(h);
    await this.storage.set(SENT_KEY, this.sent);
    const lines = fresh.map((h) => `${h.label} ${h.used}%`);
    await this.hooks.push({ title: `사용량 ${a.threshold}% 넘음`, body: lines.join(" · ").slice(0, 180), url: "./#/usage", tag: "usage-alert" }).catch(() => {});
    return fresh;
  }
}
