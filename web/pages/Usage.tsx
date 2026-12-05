import { useEffect, useState } from "react";
import { api, type UsageHost, type UsageWindow } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";

function resetIn(iso: string | null | undefined, now: number): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - now;
  if (!(ms > 0)) return "";
  const h = Math.floor(ms / 3_600_000);
  if (h >= 48) return `${Math.round(h / 24)}일 뒤 초기화`;
  if (h >= 1) return `${h}시간 뒤 초기화`;
  return `${Math.max(1, Math.round(ms / 60_000))}분 뒤 초기화`;
}

function Bar({ w, now }: { w: UsageWindow; now: number }) {
  const used = w.usedPct ?? (w.remainingPct != null ? 100 - w.remainingPct : null);
  const tone = used == null ? "" : used >= 90 ? "bad" : used >= 70 ? "warn" : "ok";
  return (
    <div className="usage-window">
      <div className="usage-row">
        <span>{w.label}</span>
        <span className="spacer" />
        <strong>{used == null ? "—" : `${Math.round(used)}%`}</strong>
      </div>
      <div className="usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? 0} aria-label={w.label}>
        <i className={tone} style={{ width: `${Math.min(100, Math.max(0, used ?? 0))}%` }} />
      </div>
      <div className="muted small">{resetIn(w.resetsAt, now)}</div>
    </div>
  );
}

export function Usage() {
  const [hosts, setHosts] = useState<UsageHost[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = useNow(60_000);
  const load = (refresh = false) => {
    setBusy(true);
    api
      .usage(refresh)
      .then((r) => (setHosts(r.hosts), setError(null)))
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
  };
  useEffect(() => load(), []);
  const multi = (hosts?.length ?? 0) > 1;
  return (
    <div className="page narrow">
      <div className="page-header">
        <h1>사용량</h1>
        <button className="button" disabled={busy} onClick={() => load(true)}>
          {busy ? "불러오는 중…" : "새로고침"}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {hosts?.length === 0 ? <p className="muted">연결된 호스트 없음</p> : null}
      {hosts?.map((h) => (
        <section key={h.hostId} className="usage-host">
          {multi ? <h3 className="muted small">{h.label}</h3> : null}
          {h.error ? <p className="error small">{h.error}</p> : null}
          <div className="usage-grid">
            {h.providers.map((p) => (
              <div key={p.providerId + p.displayName} className="panel usage-card">
                <div className="usage-head">
                  <ProviderLogo provider={p.providerId} size={20} />
                  <strong>{p.displayName}</strong>
                  {p.planLabel ? <span className="tag">{p.planLabel}</span> : null}
                </div>
                {p.error ? <p className="error small">{p.error}</p> : null}
                {p.windows.map((w) => (
                  <Bar key={w.id} w={w} now={now} />
                ))}
                {p.balances.map((b) => (
                  <div key={b.id} className="usage-row small">
                    <span>{b.label}</span>
                    <span className="spacer" />
                    <span>
                      {b.remaining ?? "—"}
                      {b.limit != null ? ` / ${b.limit}` : ""} {b.unit}
                    </span>
                  </div>
                ))}
                {p.details
                  .filter((d) => !/reset/i.test(d.id))
                  .map((d) => (
                    <div key={d.id} className="usage-row small muted">
                      <span>{d.label}</span>
                      <span className="spacer" />
                      <span>{d.value}</span>
                    </div>
                  ))}
                {!p.windows.length && !p.balances.length && !p.error ? <p className="muted small">정보 없음</p> : null}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
