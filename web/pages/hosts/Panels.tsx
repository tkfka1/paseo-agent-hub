import { useEffect, useState } from "react";
import { api, type AutoLogEntry, type AutoRule } from "../../api";
import { useLive } from "../../live";

export function BackupPanel() {
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<unknown>(null);
  const [auto, setAuto] = useState<Awaited<ReturnType<typeof api.backupStatus>> | null>(null);
  const [running, setRunning] = useState(false);
  const refresh = () => void api.backupStatus().then(setAuto).catch(() => {});
  useEffect(refresh, []);
  const last = auto?.last;
  return (
    <div className="panel backup-panel">
      <h3>백업</h3>
      <p className="muted small">호스트(비밀번호 포함), 그룹, 메모, 알림 구독</p>
      {auto?.scheduled ? (
        <p className="small">
          자동: 매일{auto.encrypted ? " · 암호화" : ""}
          {last ? (last.ok ? ` · 마지막 ${new Date(last.at).toLocaleString()}` : ` · 실패: ${last.error}`) : ""}
          <button
            className="button small"
            disabled={running}
            onClick={() => {
              setRunning(true);
              setError(null);
              api
                .backupRun()
                .catch((e) => setError((e as Error).message))
                .finally(() => (setRunning(false), refresh()));
            }}
          >
            {running ? "백업 중…" : "지금 백업"}
          </button>
        </p>
      ) : null}
      <div className="row">
        <a className="button" href="./api/backup" download>
          내려받기
        </a>
        <label className="button">
          복원…
          <input
            type="file"
            accept="application/json,.json,.enc"
            hidden
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (!file) return;
              setError(null);
              setStatus(null);
              const text = (await file.text()).trim();
              if (text.startsWith("enc:v1:")) return setPending(text);
              try {
                setPending(JSON.parse(text));
              } catch {
                setError("백업 파일이 아닙니다.");
              }
            }}
          />
        </label>
        {pending ? (
          <>
            <button
              className="button danger"
              onClick={() =>
                void api
                  .restore(pending)
                  .then((r) => {
                    setPending(null);
                    setStatus(`복원됨: ${r.restored.join(", ")}`);
                    setTimeout(() => location.reload(), 800);
                  })
                  .catch((e) => setError((e as Error).message))
              }
            >
              지금 데이터를 덮어쓰기
            </button>
            <button className="button" onClick={() => setPending(null)}>
              취소
            </button>
          </>
        ) : null}
      </div>
      {status ? <p className="small">{status}</p> : null}
      {error ? <p className="error small">{error}</p> : null}
    </div>
  );
}

export function RulesPanel() {
  const { agents, boards } = useLive();
  const [data, setData] = useState<{ rules: AutoRule[]; log: AutoLogEntry[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => void api.rules().then(setData).catch((e) => setError((e as Error).message));
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, []);
  const scopeLabel = (r: AutoRule) =>
    r.scope.type === "all"
      ? "모든 에이전트"
      : r.scope.type === "group"
        ? `그룹 ${boards.groups.find((g) => g.id === (r.scope as { id: string }).id)?.name ?? "(삭제됨)"}`
        : (agents.find((a) => r.scope.type === "agent" && a.hostId === r.scope.hostId && a.id === r.scope.agentId)?.title ?? "에이전트");
  const run = (p: Promise<unknown>) => void p.then(load).catch((e) => setError((e as Error).message));
  return (
    <div className="panel rules-panel">
      <h3>자동 허용 규칙</h3>
      <p className="muted small">권한 요청 창의 "허브 자동 허용…"으로 추가합니다. 계획 승인과 질문은 자동으로 허용하지 않습니다.</p>
      {data && !data.rules.length ? <p className="muted small">규칙 없음</p> : null}
      {data?.rules.map((r) => (
        <div key={r.id} className={`rule-row ${r.enabled ? "" : "off"}`}>
          <label className="check">
            <input type="checkbox" checked={r.enabled} onChange={(e) => run(api.setRule(r.id, e.target.checked))} />
          </label>
          <code>
            {r.tool}
            {r.commandPrefix ? ` ${r.commandPrefix} …` : ""}
          </code>
          <span className="muted small">{scopeLabel(r)}</span>
          <span className="spacer" />
          <button className="icon" title="규칙 삭제" onClick={() => run(api.removeRule(r.id))}>
            ✕
          </button>
        </div>
      ))}
      {data?.log.length ? (
        <details className="rule-log">
          <summary className="small">최근 자동 허용 {data.log.length}건</summary>
          {data.log.slice(0, 30).map((l, i) => (
            <div key={i} className="small rule-log-row">
              <span className="muted">{new Date(l.at).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
              <span>{l.agentTitle ?? l.agentId}</span>
              <code>
                {l.tool}
                {l.summary ? `: ${l.summary}` : ""}
              </code>
            </div>
          ))}
        </details>
      ) : null}
      {error ? <p className="error small">{error}</p> : null}
    </div>
  );
}

