import { olderThan, type PaseoNotes } from "./patchnotes.js";
import type { Storage } from "./storage.js";

interface HostLike {
  id: string;
  label: string;
  status: string;
  version: string | null;
}
interface ConnectionLike {
  daemonInfo(): Promise<unknown>;
  maintain(action: "check", provider?: string): Promise<unknown>;
}
export interface VersionDeps {
  hosts(): HostLike[];
  connection(hostId: string): ConnectionLike;
  notes(): Promise<Pick<PaseoNotes, "latest">>;
  send(payload: { title: string; body: string; url: string; tag: string }): Promise<unknown>;
  enabled(): boolean;
  log(msg: string, extra?: object): void;
}

const EVERY_MS = 6 * 3_600_000;
const FIRST_MS = 3 * 60_000;
const REMEMBER = 300;

/**
 * Looks, every few hours, for a newer Paseo on each host and a newer version of each provider's CLI,
 * and sends one push for what is new since the last push. What was already announced is remembered.
 */
export class VersionWatcher {
  private timer: NodeJS.Timeout | null = null;
  private announced: string[] = [];
  private stopped = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly storage: Storage,
    private readonly deps: VersionDeps,
  ) {}

  private track<T>(task: Promise<T>): Promise<T> {
    this.inFlight.add(task);
    void task.then(
      () => this.inFlight.delete(task),
      () => this.inFlight.delete(task),
    );
    return task;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.announced = (await this.storage.get<string[]>("versionAlerts")) ?? [];
    const loop = (ms: number) => {
      if (this.stopped) return;
      this.timer = setTimeout(() => {
        this.timer = null;
        if (this.stopped) return;
        void this.check().catch((e) => this.deps.log("version check failed", { error: (e as Error).message }));
        if (!this.stopped) loop(EVERY_MS);
      }, ms);
      this.timer.unref?.();
    };
    loop(FIRST_MS);
  }

  /** Stops scheduling checks and waits for an in-flight check before storage closes. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await Promise.all([...this.inFlight]);
  }

  /** What is out of date right now: one line per host and item, with a key that names the new version. */
  async scan(): Promise<Array<{ key: string; line: string }>> {
    const latest = (await this.deps.notes().catch(() => ({ latest: null }))).latest;
    const out: Array<{ key: string; line: string }> = [];
    for (const h of this.deps.hosts().filter((x) => x.status === "online")) {
      if (latest && olderThan(h.version, latest)) out.push({ key: `paseo:${h.id}:${latest}`, line: `${h.label} Paseo ${h.version} → ${latest}` });
      try {
        const info = (await this.deps.connection(h.id).daemonInfo()) as { providers?: Array<{ provider: string; available: boolean; canUpdate: boolean; version: string | null }> };
        for (const p of info.providers ?? []) {
          if (!p.available || !p.canUpdate) continue;
          const r = (await this.deps.connection(h.id).maintain("check", p.provider).catch(() => null)) as { status?: string; versions?: string[] } | null;
          if (r?.status === "available" && r.versions?.[0]) out.push({ key: `provider:${h.id}:${p.provider}:${r.versions[0]}`, line: `${h.label} ${p.provider} ${p.version ?? ""} → ${r.versions[0]}`.replace("  ", " ") });
        }
      } catch {
        /* a host that cannot answer is skipped this round */
      }
    }
    return out;
  }

  /** Scans and pushes what has not been announced yet. Returns the lines sent. */
  check(): Promise<string[]> {
    if (this.stopped) return Promise.resolve([]);
    return this.track(this.runCheck());
  }

  private async runCheck(): Promise<string[]> {
    if (!this.deps.enabled()) return [];
    const fresh = (await this.scan()).filter((x) => !this.announced.includes(x.key));
    if (!fresh.length) return [];
    this.announced = [...this.announced, ...fresh.map((x) => x.key)].slice(-REMEMBER);
    await this.storage.set("versionAlerts", this.announced);
    const lines = fresh.map((x) => x.line);
    await this.deps.send({ title: `새 버전 ${lines.length}개`, body: lines.join(" · ").slice(0, 180), url: "./#/hosts", tag: "version-alert" }).catch(() => {});
    return lines;
  }
}
