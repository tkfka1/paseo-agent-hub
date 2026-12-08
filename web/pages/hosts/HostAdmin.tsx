import { useEffect, useState } from "react";
import { api, type HostInfo } from "../../api";
import { ProviderLogo } from "../../components/ProviderLogo";
import { formatAgo, type Host } from "../../types";
import { useNow } from "../../hooks";

const since = (iso: string | null) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return m < 60 ? `${m}분` : m < 2880 ? `${Math.round(m / 60)}시간` : `${Math.round(m / 1440)}일`;
};

/** Daemon version, uptime and providers, with update checks, updates and restart. */
export function HostAdmin({ host }: { host: Host }) {
  const [info, setInfo] = useState<HostInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"update-daemon" | "restart" | `update:${string}` | null>(null);
  const load = () => void api.hostInfo(host.id).then(setInfo).catch((e) => setError((e as Error).message));
  useEffect(load, [host.id]);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    setConfirm(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const check = (provider: string) =>
    act(`check:${provider}`, async () => {
      const r = (await api.maintain(host.id, "check", provider)).result as { status?: string; versions?: string[] } | null;
      setChecks((c) => ({
        ...c,
        [provider]: !r ? "확인 불가" : r.status === "available" ? `새 버전 ${r.versions?.[0] ?? ""}` : r.status === "current" ? "최신" : String(r.status ?? "확인 불가"),
      }));
    });
  if (!info) return <div className="host-admin muted small">{error ?? "불러오는 중…"}</div>;
  return (
    <div className="host-admin">
      <div className="host-admin-row small">
        <span>Paseo v{info.version ?? "?"}</span>
        {info.startedAt ? <span className="muted">· 실행 {since(info.startedAt)}째</span> : null}
        {info.relay ? <span className="muted">· 릴레이 켜짐</span> : null}
        <span className="spacer" />
        {confirm === "update-daemon" ? (
          <>
            <span className="small">Paseo를 업데이트할까요? 잠시 끊깁니다.</span>
            <button className="button small danger" onClick={() => void act("update-daemon", () => api.maintain(host.id, "update-daemon"))}>
              업데이트
            </button>
            <button className="button small" onClick={() => setConfirm(null)}>
              취소
            </button>
          </>
        ) : confirm === "restart" ? (
          <>
            <span className="small">재시작할까요? 실행 중인 작업이 멈출 수 있습니다.</span>
            <button className="button small danger" onClick={() => void act("restart", () => api.maintain(host.id, "restart"))}>
              재시작
            </button>
            <button className="button small" onClick={() => setConfirm(null)}>
              취소
            </button>
          </>
        ) : (
          <>
            <button className="button small" disabled={!!busy} onClick={() => setConfirm("update-daemon")}>
              {busy === "update-daemon" ? "업데이트 중…" : "Paseo 업데이트"}
            </button>
            <button className="button small" disabled={!!busy} onClick={() => setConfirm("restart")}>
              {busy === "restart" ? "재시작 중…" : "재시작"}
            </button>
          </>
        )}
      </div>
      <div className="host-providers">
        {info.providers.map((p) => (
          <div key={p.provider} className={`host-provider ${p.available ? "" : "off"}`}>
            <ProviderLogo provider={p.provider} size={16} />
            <span className="host-provider-name">{p.provider}</span>
            <span className="muted small">{p.available ? (p.version ? `v${p.version}` : "설치됨") : "없음"}</span>
            <span className="spacer" />
            {checks[p.provider] ? <span className={`small ${checks[p.provider].startsWith("새 버전") ? "warn-text" : "muted"}`}>{checks[p.provider]}</span> : null}
            {p.available && p.canUpdate ? (
              confirm === `update:${p.provider}` ? (
                <>
                  <button
                    className="button small danger"
                    onClick={() =>
                      void act(`update:${p.provider}`, async () => {
                        await api.maintain(host.id, "update-provider", p.provider);
                        setChecks((c) => ({ ...c, [p.provider]: "업데이트함" }));
                        load();
                      })
                    }
                  >
                    업데이트
                  </button>
                  <button className="button small" onClick={() => setConfirm(null)}>
                    취소
                  </button>
                </>
              ) : (
                <>
                  <button className="button small" disabled={!!busy} onClick={() => void check(p.provider)}>
                    {busy === `check:${p.provider}` ? "확인 중…" : "확인"}
                  </button>
                  {checks[p.provider]?.startsWith("새 버전") ? (
                    <button className="button small primary" disabled={!!busy} onClick={() => setConfirm(`update:${p.provider}`)}>
                      {busy === `update:${p.provider}` ? "업데이트 중…" : "업데이트"}
                    </button>
                  ) : null}
                </>
              )
            ) : null}
          </div>
        ))}
      </div>
      {error ? <div className="error small">{error}</div> : null}
    </div>
  );
}

/** 응답 시간, 연결된 지, 끊긴 기록: how the hub's link to this host has been since the hub started. */
export function HostHealthLine({ host }: { host: Host }) {
  const h = host.health;
  const now = useNow(30_000);
  if (!h) return null;
  const since = (iso: string | null) => (iso ? formatAgo(iso, now).replace(/ 전$/, "") : "");
  const tone = h.latencyMedianMs == null ? "" : h.latencyMedianMs >= 800 ? "bad" : h.latencyMedianMs >= 300 ? "warn" : "ok";
  const parts: React.ReactNode[] = [];
  if (host.status === "online" && h.latencyMs != null)
    parts.push(
      <span key="ms" className={`host-latency ${tone}`} title={`마지막 ${h.latencyMs}ms · 최근 10번 중앙값 ${h.latencyMedianMs}ms (1분마다 잼)`}>
        응답 {h.latencyMedianMs}ms
      </span>,
    );
  if (host.status === "online" && h.onlineSince) {
    const up = since(h.onlineSince);
    parts.push(<span key="up">{up === "방금" || !up ? "방금 연결됨" : `${up} 동안 연결`}</span>);
  }
  if (h.drops)
    parts.push(
      <span key="drops" title={h.lastDropReason ?? undefined}>
        끊김 {h.drops}번{h.lastDropAt ? ` · 마지막 ${formatAgo(h.lastDropAt, now)}` : ""}
        {h.lastDropReason ? ` (${h.lastDropReason.length > 40 ? `${h.lastDropReason.slice(0, 40)}…` : h.lastDropReason})` : ""}
      </span>,
    );
  else if (host.status === "online") parts.push(<span key="nodrop">허브 시작 뒤 끊긴 적 없음</span>);
  if (!parts.length) return null;
  return (
    <div className="muted small host-health">
      {parts.map((p, i) => (
        <span key={i}>
          {i ? " · " : ""}
          {p}
        </span>
      ))}
    </div>
  );
}

