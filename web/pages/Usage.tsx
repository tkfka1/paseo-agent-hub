import { useEffect, useState } from "react";
import { api, type UsageHost, type UsageProvider, type UsageWindow } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { isEmptyPlan, usedOf, useUsage } from "../usage";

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

function ProviderBlock({ p, now, local }: { p: UsageProvider; now: number; local?: boolean }) {
  const empty = !local && isEmptyPlan(p);
  return (
    <div className={`usage-prov ${empty ? "empty" : ""}`}>
      <div className="usage-head">
        <ProviderLogo provider={p.providerId} size={18} />
        <strong>{p.displayName}</strong>
        {p.planLabel ? <span className="tag">{p.planLabel}</span> : null}
      </div>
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
      {empty ? <p className="muted small">이 계정에는 쓸 수 있는 한도가 없습니다.</p> : null}
    </div>
  );
}

type LocalHost = UsageHost & { at: string | null; pending?: boolean };

/** Kiro and OpenCode numbers, read on each host by the hub. Slow (runs the CLIs), so loaded separately. */
function useLocalUsage(): { hosts: LocalHost[] | null; refresh: () => Promise<unknown> } {
  const [hosts, setHosts] = useState<LocalHost[] | null>(null);
  const load = (refresh = false) => api.localUsage(refresh).then((r) => setHosts(r.hosts));
  useEffect(() => {
    void load().catch(() => setHosts([]));
    const t = setInterval(() => void load().catch(() => {}), 120_000);
    return () => clearInterval(t);
  }, []);
  return { hosts, refresh: () => load(true) };
}

function HostPanels({ hosts, now, showEmpty, local }: { hosts: UsageHost[]; now: number; showEmpty: boolean; local?: boolean }) {
  return (
    <>
      {hosts.map((h) => {
        const list = h.providers.filter((p) => local || showEmpty || !isEmptyPlan(p));
        const at = (h as LocalHost).at;
        return (
          <section key={h.hostId} className="panel usage-host">
            <h3 className="usage-host-name">
              {h.label}
              {local && at ? <span className="muted small"> · {ago(Date.parse(at), now)}</span> : null}
            </h3>
            {h.error ? <p className={list.length ? "muted small" : "error small"}>{h.error}</p> : null}
            {(h as LocalHost).pending ? <p className="muted small">아직 조회 전입니다. 곧 채워집니다.</p> : null}
            {!h.error && !list.length && !(h as LocalHost).pending ? (
              <p className="muted small">{local ? "Kiro·OpenCode가 설치돼 있지 않습니다." : "한도를 알려 주는 제공자가 없습니다."}</p>
            ) : null}
            {list.map((p) => (
              <ProviderBlock key={p.providerId + p.displayName} p={p} now={now} local={local} />
            ))}
          </section>
        );
      })}
    </>
  );
}

/** Limits per connected host: what Paseo reports, then what the hub reads itself. */
export function Usage() {
  const { hosts, at, refresh } = useUsage(120_000);
  const local = useLocalUsage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const now = useNow(30_000);
  const hiddenCount = (hosts ?? []).reduce((n, h) => n + h.providers.filter(isEmptyPlan).length, 0);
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
            Promise.all([refresh(), local.refresh()])
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "불러오는 중…" : "새로고침"}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}

      <h2 className="usage-section">Paseo 기본 지원</h2>
      {!hosts ? <p className="muted">불러오는 중…</p> : null}
      {hosts?.length === 0 ? <p className="muted">연결된 호스트 없음</p> : null}
      {hosts ? <HostPanels hosts={hosts} now={now} showEmpty={showEmpty} /> : null}
      {hiddenCount ? (
        <button type="button" className="link-btn usage-toggle" onClick={() => setShowEmpty(!showEmpty)}>
          {showEmpty ? "한도 없는 항목 숨기기" : `한도 없는 항목 ${hiddenCount}개 보기`}
        </button>
      ) : null}
      <p className="muted small usage-note">각 호스트의 Paseo가 그 호스트에 로그인된 계정으로 제공자에게 물어 온 한도입니다. 2분마다 새로 가져옵니다.</p>

      <h2 className="usage-section">내부 사용량</h2>
      {!local.hosts ? <p className="muted">불러오는 중…</p> : null}
      {local.hosts ? <HostPanels hosts={local.hosts} now={now} showEmpty local /> : null}
      <p className="muted small usage-note">
        Paseo가 지원하지 않는 Kiro(월간 크레딧)와 OpenCode(토큰, 한도 없음)를 허브가 각 호스트에서 해당 CLI로 직접 읽어 옵니다. 허브가 30분마다 알아서 조회해 두고, 이 화면은 저장된 값만 보여 줍니다. 모델은 호출하지 않습니다.
      </p>
    </div>
  );
}
