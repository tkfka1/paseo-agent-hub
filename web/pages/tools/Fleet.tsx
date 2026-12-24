import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AuditEntry, type FleetRun, type FleetStep, type ToolsView } from "../../api";
import { toolHistory } from "../../toolHistory";

const MARK: Record<FleetStep["status"], string> = { waiting: "대기", running: "하는 중…", done: "완료", failed: "실패", skipped: "건너뜀" };

/**
 * 모든 호스트 한 번에 업데이트: one button for every host, one after another (Paseo first, then the
 * tools), with what each host is doing and how it ended. The hub does the work; this page can be closed.
 */
export function FleetBar({ view, busy, onFinished, onRunning }: { view: ToolsView | null; busy: boolean; onFinished: () => void; onRunning: (running: boolean) => void }) {
  const [run, setRun] = useState<FleetRun | null>(null);
  const [asking, setAsking] = useState(false);
  const [includeBusy, setIncludeBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const was = useRef<string | null>(null);
  // The page passes new functions on every render: the timer must not restart with each one.
  const finished = useRef(onFinished);
  finished.current = onFinished;
  const load = useCallback(() => api.fleet().then((r) => setRun(r.run), () => undefined), []);
  useEffect(() => void load(), [load]);
  // While it runs, read how far it got; when it ends, the page reads the hosts again.
  useEffect(() => {
    if (run?.status !== "running") {
      if (was.current === "running") finished.current();
      was.current = run?.status ?? null;
      return;
    }
    was.current = "running";
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [run?.status, load]);

  const hosts = (view?.hosts ?? []).filter((h) => h.online);
  const todo = hosts
    .map((h) => ({ h, paseo: h.paseo?.behind ? 1 : 0, tools: h.tools.filter((t) => t.update === "available" && t.updateVia).length }))
    .filter((x) => x.paseo + x.tools > 0);
  const busyHosts = todo.filter((x) => x.paseo && x.h.running > 0);
  const start = () => {
    setError(null);
    setAsking(false);
    api.updateAll(includeBusy).then((r) => setRun(r.run), (e) => setError((e as Error).message));
  };
  const running = run?.status === "running";
  useEffect(() => onRunning(running), [running, onRunning]);
  const fresh = run && (running || Date.now() - Date.parse(run.finishedAt ?? run.startedAt) < 30 * 60_000);
  return (
    <div className="fleet">
      {!running && todo.length ? (
        asking ? (
          <div className="fleet-ask small">
            <div>
              호스트 {todo.length}곳을 한 곳씩 차례로 업데이트합니다: Paseo {todo.reduce((n, x) => n + x.paseo, 0)}개, 도구 {todo.reduce((n, x) => n + x.tools, 0)}개. 이 창을 닫아도 계속됩니다.
            </div>
            {busyHosts.length ? (
              <label className="fleet-busy">
                <input type="checkbox" checked={includeBusy} onChange={(e) => setIncludeBusy(e.target.checked)} />
                에이전트가 실행 중인 호스트({busyHosts.map((x) => `${x.h.label} ${x.h.running}개`).join(", ")})의 Paseo도 업데이트해서 멈추게 하기. 끄면 그 호스트의 Paseo는 건너뜁니다.
              </label>
            ) : null}
            <span className="fleet-buttons">
              <button type="button" className="button small danger" onClick={start}>
                실행
              </button>
              <button type="button" className="button small" onClick={() => setAsking(false)}>
                취소
              </button>
            </span>
          </div>
        ) : (
          <button type="button" className="button small primary" disabled={busy} onClick={() => setAsking(true)}>
            모든 호스트 한 번에 업데이트
          </button>
        )
      ) : null}
      {error ? <div className="error small">{error}</div> : null}
      {run && fresh ? (
        <div className="fleet-run" data-fleet={run.status} role="status">
          <div className="fleet-head small">
            <strong>{running ? "모든 호스트 업데이트하는 중" : run.status === "cancelled" ? "업데이트를 멈췄습니다" : "모든 호스트 업데이트 끝"}</strong>
            {running ? (
              <button type="button" className="button small" onClick={() => void api.cancelFleet().then((r) => setRun(r.run))}>
                지금 하는 것까지만 하고 멈추기
              </button>
            ) : null}
          </div>
          <table className="fleet-table">
            <tbody>
              {run.hosts.map((h) => (
                <tr key={h.hostId} data-host-status={h.status}>
                  <th scope="row">
                    {h.label}
                    <span className={`fleet-mark ${h.status}`}>{MARK[h.status]}</span>
                  </th>
                  <td>
                    {h.steps.map((s) => (
                      <div key={`${s.kind}:${s.tool ?? ""}`} className={`fleet-step ${s.status}`}>
                        <b>{s.label}</b> {s.change ? <span className="muted">{s.change}</span> : null} <span className="fleet-mark">{MARK[s.status]}</span>
                        {s.message && s.status !== "waiting" ? <span className={s.status === "failed" ? "error" : "muted"}> {s.message}</span> : null}
                      </div>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

/** What was done to the hosts' tools (updates, installs, sign-ins), newest first, from the audit trail. */
export function ToolHistory({ view, refresh }: { view: ToolsView | null; refresh: number }) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) void api.audit(400).then((r) => setEntries(r.entries), () => setEntries([]));
  }, [open, refresh]);
  const hosts = new Map((view?.hosts ?? []).map((h) => [h.hostId, h.label]));
  const tools = new Map((view?.hosts ?? []).flatMap((h) => h.tools.map((t) => [t.id, t.label] as const)));
  const rows = entries ? toolHistory(entries, hosts, tools) : [];
  return (
    <div className="tool-history">
      <button type="button" className="link-btn small" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "기록 접기" : "업데이트·로그인 기록"}
      </button>
      {open ? (
        rows.length ? (
          <ul className="small">
            {rows.map((r) => (
              <li key={r.id}>
                <span className="muted">{new Date(r.at).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span> {r.what}{" "}
                <span className={r.ok === false ? "error" : r.ok ? "ok-text" : "muted"}>{r.result}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted small">{entries ? "아직 기록이 없습니다." : "불러오는 중…"}</p>
        )
      ) : null}
    </div>
  );
}
