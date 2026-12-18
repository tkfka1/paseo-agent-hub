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
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";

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
  /** Bumped on restore so usage checks started before it cannot write the restored sent/config state. */
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private scheduleQueue: Promise<void> = Promise.resolve();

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
    private readonly gate: RestoreGate = new RestoreGate(),
  ) {}

  async load(): Promise<void> {
    const saved = await this.storage.get<Partial<AutomationConfig>>(KEY);
    this.config = { ...structuredClone(DEFAULT_AUTOMATION), ...(saved ?? {}) };
    const { enabled, threshold } = { ...DEFAULT_AUTOMATION.usageAlert, ...(saved?.usageAlert ?? {}) };
    this.config.usageAlert = { enabled, threshold };
    this.sent = (await this.storage.get<Record<string, string>>(SENT_KEY)) ?? {};
  }

  /** Stops pre-restore usage work before the backup import writes restored keys. */
  beginRestore(): void {
    this.generation += 1;
  }

  /** Clears in-memory config/sent and re-reads storage, then tells browsers (used after a restore). */
  async reload(): Promise<void> {
    this.generation += 1;
    await this.load();
    this.hooks.onChange();
  }

  get(): AutomationConfig {
    return structuredClone(this.config);
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.run(() => {
      const operation = this.queue.then(fn);
      this.queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
  }

  set(patch: Partial<AutomationConfig>): Promise<AutomationConfig> {
    return this.mutate(async () => {
      const next: AutomationConfig = { ...structuredClone(this.config), ...structuredClone(patch) };
      // New schedules get an id; keep what ran.
      next.schedules = next.schedules.map((s) => ({ ...s, id: s.id || randomUUID().slice(0, 8) }));
      next.snippets = next.snippets.map((s) => ({ ...s, id: s.id || randomUUID().slice(0, 8) }));
      await this.commitConfig(next);
      return this.get();
    });
  }

  /** Persists the whole config before publishing it to memory/listeners. */
  private async commitConfig(next: AutomationConfig): Promise<void> {
    await commitStorageWrite("automation write", () => this.storage.set(KEY, next), this.hooks.log);
    this.config = next;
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
    const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
    const runSchedulesTick = () => {
      this.track(
        this.runSchedules(new Date()).catch((error) => {
          this.hooks.log("schedule failed", { error: errorMessage(error) });
        }),
      );
    };
    const checkUsageTick = () => {
      this.track(
        this.checkUsage().catch((error) => {
          this.hooks.log("usage check failed", { error: errorMessage(error) });
        }),
      );
    };
    // Check schedules at the start of every minute; usage every 5 minutes.
    const tick = () => {
      if (this.stopped) return;
      runSchedulesTick();
      this.timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 200);
      this.timer.unref();
    };
    this.timer = setTimeout(tick, 60_000 - (Date.now() % 60_000) + 200);
    this.timer.unref();
    this.usageTimer = setInterval(() => {
      if (!this.stopped) checkUsageTick();
    }, 5 * 60_000);
    this.usageTimer.unref();
    this.usageFirstTimer = setTimeout(() => {
      this.usageFirstTimer = null;
      if (!this.stopped) checkUsageTick();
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

  runSchedules(now: Date): Promise<number> {
    return this.gate.run(() => {
      const operation = this.scheduleQueue.then(async () => {
        const snapshot = structuredClone(this.config);
        const results = new Map<string, { lastRun: string; lastResult: string; once: boolean }>();
        for (const s of snapshot.schedules) {
          if (!isDue(s, now, snapshot.timeZone)) continue;
          const z = zoned(now, snapshot.timeZone);
          const lastRun = `${z.date} ${z.time}`;
          let lastResult: string;
          const i = s.agent.indexOf(":");
          try {
            await this.manager.connection(s.agent.slice(0, i)).send(s.agent.slice(i + 1), s.text, { activeTurnBehavior: s.mode });
            lastResult = "보냄";
          } catch (e) {
            lastResult = `실패: ${(e as Error).message}`;
            this.hooks.log("schedule failed", { id: s.id, error: (e as Error).message });
          }
          results.set(s.id, { lastRun, lastResult, once: Boolean(s.once) });
        }
        if (!results.size) return 0;
        // Merge each run result into the latest config so a concurrent user edit is not overwritten.
        await this.mutate(async () => {
          const next = structuredClone(this.config);
          for (const s of next.schedules) {
            const result = results.get(s.id);
            if (!result) continue;
            s.lastRun = result.lastRun;
            s.lastResult = result.lastResult;
            if (result.once) s.enabled = false;
          }
          await this.commitConfig(next);
        });
        return results.size;
      });
      this.scheduleQueue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    });
  }

  async checkUsage(): Promise<UsageHit[]> {
    const generation = this.generation;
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
    let fresh: UsageHit[] = [];
    await this.mutate(async () => {
      if (generation !== this.generation) return;
      const current = this.config.usageAlert;
      if (!current.enabled) return;
      const threshold = current.threshold;
      fresh = usageHits(hosts, threshold).filter((h) => (this.sent[h.key] ?? "").slice(0, 13) !== windowOf(h));
      if (!fresh.length) return;
      const nextSent = { ...this.sent };
      for (const h of fresh) nextSent[h.key] = windowOf(h);
      await commitStorageWrite("automation sent write", () => this.storage.set(SENT_KEY, nextSent), this.hooks.log);
      this.sent = nextSent;
      // Deliver before leaving the gated operation: once sent is persisted and drained, a restore
      // must not invalidate this generation before the matching alert is pushed.
      const lines = fresh.map((h) => `${h.label} ${h.used}%`);
      await this.hooks.push({ title: `사용량 ${threshold}% 넘음`, body: lines.join(" · ").slice(0, 180), url: "./#/usage", tag: "usage-alert" }).catch(() => {});
    });
    if (!fresh.length) return [];
    return fresh;
  }
}
