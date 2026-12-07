import { useState } from "react";
import type { UsageWindow } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { fullest, isEmptyPlan, mergeAccounts, usedOf, useUsage } from "../usage";

/** "2시간 뒤 · 오늘 18:00" */
function resetText(iso: string | null | undefined, now: number): string {
  if (!iso) return "";
  const t = new Date(iso);
  const ms = t.getTime() - now;
  if (!(ms > 0)) return "";
  const h = Math.floor(ms / 3_600_000);
  const rel = h >= 48 ? `${Math.round(h / 24)}일 뒤` : h >= 1 ? `${h}시간 뒤` : `${Math.max(1, Math.round(ms / 60_000))}분 뒤`;
  const today = new Date(now);
  const sameDay = t.toDateString() === today.toDateString();
  const tomorrow = new Date(now + 86_400_000).toDateString() === t.toDateString();
  const hm = t.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = sameDay ? "오늘" : tomorrow ? "내일" : `${t.getMonth() + 1}/${t.getDate()}(${"일월화수목금토"[t.getDay()]})`;
  return `${rel} 초기화 · ${day} ${hm}`;
}

const toneOf = (used: number | null) => (used == null ? "" : used >= 90 ? "bad" : used >= 70 ? "warn" : "ok");

function Bar({ w, now }: { w: UsageWindow; now: number }) {
  const used = usedOf(w);
  return (
    <div className="usage-window">
      <div className="usage-row">
        <span>{w.label}</span>
        <span className="spacer" />
        <strong className={`usage-pct ${toneOf(used)}`}>{used == null ? "—" : `${Math.round(used)}%`}</strong>
      </div>
      <div className="usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? 0} aria-label={w.label}>
        <i className={toneOf(used)} style={{ width: `${Math.min(100, Math.max(0, used ?? 0))}%` }} />
      </div>
      <div className="muted small">{resetText(w.resetsAt, now)}</div>
    </div>
  );
}

const ago = (at: number | null, now: number) => {
  if (!at) return "";
  const m = Math.round((now - at) / 60_000);
  return m < 1 ? "방금 조회" : `${m}분 전 조회`;
};

export function Usage() {
  const { hosts, at, refresh } = useUsage(120_000);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const now = useNow(30_000);
  const multi = (hosts?.length ?? 0) > 1;
  const merged = mergeAccounts(hosts ?? []);
  const shown = merged.filter((m) => showEmpty || !isEmptyPlan(m.p));
  const hiddenCount = merged.length - merged.filter((m) => !isEmptyPlan(m.p)).length;
  const top = fullest(hosts ?? []);
  return (
    <div className="page narrow">
      <div className="page-header">
        <h1>사용량</h1>
        <span className="muted small usage-at">{ago(at, now)}</span>
        <button
          className="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            refresh()
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "불러오는 중…" : "새로고침"}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {!hosts ? <p className="muted">불러오는 중…</p> : null}
      {hosts?.length === 0 ? <p className="muted">연결된 호스트 없음</p> : null}
      {top ? (
        <div className={`panel usage-summary ${toneOf(top.used)}`}>
          <ProviderLogo provider={top.p.providerId} size={18} />
          <span>
            가장 많이 쓴 한도: <strong>{top.p.displayName.replace(/\s*\(.*\)$/, "")}</strong> {top.w.label}{" "}
            <strong className={`usage-pct ${toneOf(top.used)}`}>{Math.round(top.used)}%</strong>
          </span>
          <span className="muted small">{resetText(top.w.resetsAt, now)}</span>
        </div>
      ) : null}
      {hosts?.filter((h) => h.error).map((h) => (
        <p key={h.hostId} className="error small">
          {h.label}: {h.error}
        </p>
      ))}
      <div className="usage-grid">
        {shown.map(({ p, hostLabels }) => (
          <div key={p.providerId + p.displayName + hostLabels[0]} className={`panel usage-card ${isEmptyPlan(p) ? "empty" : ""}`}>
            <div className="usage-head">
              <ProviderLogo provider={p.providerId} size={20} />
              <strong>{p.displayName}</strong>
              {p.planLabel ? <span className="tag">{p.planLabel}</span> : null}
            </div>
            {multi ? <div className="muted small usage-hosts">{hostLabels.join(" · ")}</div> : null}
            {p.error ? <p className={p.windows.length || p.status === "not_fetched" ? "muted small" : "error small"}>{p.error}</p> : null}
            {p.windows.map((w) => (
              <Bar key={w.id} w={w} now={now} />
            ))}
            {p.balances
              .filter((b) => (b.limit ?? 0) > 0 || (b.remaining ?? 0) > 0)
              .map((b) => (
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
              .filter((d) => !/reset/i.test(d.id) && !/^0\s*\/\s*0$/.test(d.value.trim()))
              .map((d) => (
                <div key={d.id} className="usage-row small muted">
                  <span>{d.label}</span>
                  <span className="spacer" />
                  <span>{d.value}</span>
                </div>
              ))}
            {isEmptyPlan(p) ? <p className="muted small">이 계정에는 쓸 수 있는 한도가 없습니다.</p> : null}
          </div>
        ))}
      </div>
      {hiddenCount ? (
        <button type="button" className="link-btn usage-toggle" onClick={() => setShowEmpty(!showEmpty)}>
          {showEmpty ? "한도 없는 항목 숨기기" : `한도 없는 항목 ${hiddenCount}개 보기`}
        </button>
      ) : null}
      <p className="muted small usage-note">
        각 호스트의 Paseo가 그 호스트에 로그인된 계정으로 제공자에게 물어 온 한도입니다. 2분마다 새로 가져옵니다. Kiro, OpenCode처럼 Paseo가 사용량을 지원하지
        않는 제공자는 나오지 않습니다.
      </p>
    </div>
  );
}
