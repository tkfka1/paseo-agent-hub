import { useState } from "react";
import { api } from "../api";
import { useLive } from "../live";

interface Found {
  hostId: string;
  label: string;
  paseo: { current: string | null; latest: string | null; behind: boolean };
  providers: Array<{ provider: string; current: string | null; next: string | null }>;
  error?: string;
}

const older = (a: string | null, b: string | null) => {
  if (!a || !b) return false;
  const n = (v: string) => v.replace(/^v/, "").split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
};

/** Hosts page: one button looks at every connected host's Paseo and provider versions. */
export function HostUpdates() {
  const { hosts } = useLive();
  const [found, setFound] = useState<Found[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ask, setAsk] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const scan = async () => {
    setBusy("scan");
    setError(null);
    try {
      const latest = (await api.paseoNotes().catch(() => null))?.latest ?? null;
      const out: Found[] = await Promise.all(
        hosts
          .filter((h) => h.status === "online")
          .map(async (h): Promise<Found> => {
            try {
              const info = await api.hostInfo(h.id);
              const providers = await Promise.all(
                info.providers
                  .filter((p) => p.available && p.canUpdate)
                  .map(async (p) => {
                    const r = (await api.maintain(h.id, "check", p.provider).catch(() => ({ result: null }))).result as { status?: string; versions?: string[] } | null;
                    return { provider: p.provider, current: p.version, next: r?.status === "available" ? (r.versions?.[0] ?? "새 버전") : null };
                  }),
              );
              return { hostId: h.id, label: h.label, paseo: { current: info.version, latest, behind: older(info.version, latest) }, providers };
            } catch (e) {
              return { hostId: h.id, label: h.label, paseo: { current: null, latest, behind: false }, providers: [], error: (e as Error).message };
            }
          }),
      );
      setFound(out);
    } finally {
      setBusy(null);
    }
  };

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setAsk(null);
    setError(null);
    try {
      await fn();
      await scan();
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  };

  const pending = (found ?? []).flatMap((f) => [...(f.paseo.behind ? [`paseo:${f.hostId}`] : []), ...f.providers.filter((p) => p.next).map((p) => `${p.provider}:${f.hostId}`)]);
  const confirmBtn = (key: string, label: string, action: () => Promise<unknown>, warn: string) =>
    ask === key ? (
      <>
        <span className="small">{warn}</span>
        <button className="button small danger" onClick={() => void run(key, action)}>
          업데이트
        </button>
        <button className="button small" onClick={() => setAsk(null)}>
          취소
        </button>
      </>
    ) : (
      <button className="button small primary" disabled={!!busy} onClick={() => setAsk(key)}>
        {busy === key ? "업데이트 중…" : label}
      </button>
    );

  return (
    <div className="panel host-updates">
      <div className="host-admin-row small">
        <strong>업데이트</strong>
        <span className="muted">연결된 호스트의 Paseo와 프로바이더를 한 번에 확인합니다.</span>
        <span className="spacer" />
        <button className="button small" disabled={!!busy || !hosts.some((h) => h.status === "online")} onClick={() => void scan()}>
          {busy === "scan" ? "확인 중…" : "전체 확인"}
        </button>
      </div>
      {found ? (
        <div className="host-updates-list">
          {found.map((f) => (
            <div key={f.hostId} className="host-updates-host small">
              <strong>{f.label}</strong>
              {f.error ? <span className="error"> {f.error}</span> : null}
              <div className="host-updates-row">
                <span>Paseo v{f.paseo.current ?? "?"}</span>
                {f.paseo.behind ? (
                  <>
                    <span className="warn-text">→ v{f.paseo.latest}</span>
                    <span className="spacer" />
                    {confirmBtn(`paseo:${f.hostId}`, "업데이트", () => api.maintain(f.hostId, "update-daemon"), "잠시 끊깁니다. 진행할까요?")}
                  </>
                ) : (
                  <span className="muted">{f.paseo.latest ? "최신" : "최신 버전 모름"}</span>
                )}
              </div>
              {f.providers.map((p) => (
                <div key={p.provider} className="host-updates-row">
                  <span>{p.provider}</span>
                  <span className="muted">{p.current ? `v${p.current}` : ""}</span>
                  {p.next ? (
                    <>
                      <span className="warn-text">→ {p.next}</span>
                      <span className="spacer" />
                      {confirmBtn(`${p.provider}:${f.hostId}`, "업데이트", () => api.maintain(f.hostId, "update-provider", p.provider), "업데이트할까요?")}
                    </>
                  ) : (
                    <span className="muted">최신</span>
                  )}
                </div>
              ))}
            </div>
          ))}
          <p className="muted small">{pending.length ? `새 버전 ${pending.length}개` : "모두 최신입니다."}</p>
        </div>
      ) : null}
      {error ? <div className="error small">{error}</div> : null}
    </div>
  );
}
