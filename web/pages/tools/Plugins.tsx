import { useEffect, useState } from "react";
import { api, type PluginsView } from "../../api";

const STATUS: Record<string, string> = { running: "실행 중", disabled: "꺼짐", failed: "오류" };

/** Paseo plugins on one host: on/off, reload, and the plugin's log. */
export function PluginsPanel({ hosts }: { hosts: Array<{ id: string; label: string; online: boolean }> }) {
  const online = hosts.filter((h) => h.online);
  const [hostId, setHostId] = useState<string>("");
  const [view, setView] = useState<PluginsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [logs, setLogs] = useState<{ id: string; lines: string[] } | null>(null);
  const [open, setOpen] = useState(false);
  const current = online.find((h) => h.id === hostId)?.id ?? online[0]?.id ?? "";

  useEffect(() => {
    if (!open || !current) return;
    let live = true;
    setView(null);
    setError(null);
    setLogs(null);
    api.plugins(current).then((v) => live && setView(v)).catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [open, current]);

  const act = async (id: string, action: "enable" | "disable" | "reload") => {
    setBusy(id);
    setError(null);
    try {
      setView(await api.pluginAction(current, id, action));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const showLogs = async (id: string) => {
    if (logs?.id === id) return setLogs(null);
    try {
      const r = await api.pluginLogs(current, id);
      setLogs({ id, lines: r.logs.map((l) => `${l.at.slice(11, 19)} ${l.message}`) });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!online.length) return null;
  return (
    <details className="plugins-panel" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <strong>Paseo 플러그인</strong> <span className="muted small">호스트별 켜기·끄기</span>
      </summary>
      <div className="plugins-body">
        <select value={current} onChange={(e) => setHostId(e.target.value)} aria-label="호스트">
          {online.map((h) => (
            <option key={h.id} value={h.id}>
              {h.label}
            </option>
          ))}
        </select>
        {error ? <div className="error small">{error}</div> : null}
        {!view && !error ? <div className="muted small">불러오는 중…</div> : null}
        {view?.unsupported ? <div className="muted small">이 호스트의 Paseo는 플러그인을 지원하지 않습니다. Paseo를 업데이트하세요.</div> : null}
        {view && !view.unsupported && !view.plugins.length ? <div className="muted small">설치된 플러그인이 없습니다.</div> : null}
        {view?.plugins.map((p) => (
          <div key={p.id} className="plugin-row" data-plugin={p.id}>
            <div className="plugin-main">
              <strong>{p.name ?? p.id}</strong> <span className={`pill plugin-${p.status}`}>{STATUS[p.status] ?? p.status}</span>
              {p.description ? <div className="muted small">{p.description}</div> : null}
              {p.error ? <div className="error small">{p.error}</div> : null}
            </div>
            <div className="plugin-actions">
              <button type="button" className="button small" disabled={busy === p.id} onClick={() => void act(p.id, p.enabled ? "disable" : "enable")}>
                {p.enabled ? "끄기" : "켜기"}
              </button>
              <button type="button" className="button small" disabled={busy === p.id || !p.enabled} onClick={() => void act(p.id, "reload")}>
                다시 불러오기
              </button>
              <button type="button" className="button small" onClick={() => void showLogs(p.id)}>
                로그
              </button>
            </div>
            {logs?.id === p.id ? <pre className="plugin-log">{logs.lines.length ? logs.lines.join("\n") : "로그가 없습니다."}</pre> : null}
          </div>
        ))}
      </div>
    </details>
  );
}
