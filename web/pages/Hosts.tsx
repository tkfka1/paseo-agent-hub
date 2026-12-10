import { useState } from "react";
import { api } from "../api";
import { useLive } from "../live";
import { type Host } from "../types";
import { HostUpdates } from "./HostUpdates";
import { DirectForm, LinkForm, PasswordInput, PasswordPrompt, isAuth } from "./hosts/Forms";
import { HostAdmin, HostHealthLine } from "./hosts/HostAdmin";

const STATUS_LABEL: Record<string, string> = {
  online: "온라인",
  connecting: "연결 중",
  offline: "오프라인",
  error: "오류",
  disabled: "꺼짐",
};

export function Hosts() {
  const { hosts } = useLive();
  const [adding, setAdding] = useState<null | "menu" | "direct" | "link">(hosts.length === 0 ? "menu" : null);
  const close = () => setAdding(null);

  return (
    <div className="page narrow">
      <div className="page-header">
        <div>
          <h1 className="hk-visually-hidden">호스트</h1>
        </div>
        {adding === null ? (
          <button className="button primary" onClick={() => setAdding("menu")}>
            호스트 추가
          </button>
        ) : null}
      </div>

      {hosts.length ? <HostUpdates /> : null}

      {adding === "menu" ? (
        <div className="panel">
          <h3>연결 추가</h3>
          <div className="methods">
            <button className="method" onClick={() => setAdding("direct")}>
              <strong>직접 연결</strong>
              <span className="muted small">로컬 네트워크 또는 VPN.</span>
            </button>
            <button className="method" onClick={() => setAdding("link")}>
              <strong>페어링 링크 붙여넣기</strong>
              <span className="muted small">암호화된 릴레이 연결.</span>
            </button>
          </div>
          {hosts.length > 0 ? (
            <div className="actions">
              <button className="button" onClick={close}>
                취소
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {adding === "direct" ? <DirectForm onDone={close} onBack={() => setAdding("menu")} /> : null}
      {adding === "link" ? <LinkForm onDone={close} onBack={() => setAdding("menu")} /> : null}

      <div className="host-list">
        {hosts.length === 0 && adding === null ? <p className="muted">호스트 없음</p> : null}
        {hosts.map((host) => (
          <HostCard key={host.id} host={host} />
        ))}
      </div>


    </div>
  );
}

function HostCard({ host }: { host: Host }) {
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(host.label);
  const [password, setPassword] = useState("");
  const [connection, setConnection] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [incorrect, setIncorrect] = useState(false);
  const [admin, setAdmin] = useState(false);
  const [provState, setProvState] = useState<{ busy: boolean; text: string | null; others: Array<{ label: string; status: string; error: string | null }> }>({ busy: false, text: null, others: [] });
  const refreshProviders = () => {
    setProvState({ busy: true, text: null, others: [] });
    api
      .refreshProviders(host.id)
      .then((r) => setProvState({ busy: false, text: r.providers.map((p) => `${p.label} ${p.models.length}`).join(" · ") || "준비된 프로바이더가 없습니다", others: r.others }))
      .catch((e) => setProvState({ busy: false, text: `새로고침하지 못했습니다: ${(e as Error).message}`, others: [] }));
  };

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setIncorrect(false);
    try {
      await fn();
      return true;
    } catch (e) {
      if (isAuth(e)) setIncorrect(e.code === "incorrect_password");
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const needsPassword = host.enabled && host.authFailure !== null && !editing;

  return (
    <div className="panel host-card">
      <div className="host-head">
        <i className={`dot host-${host.status}`} />
        <strong>{host.label}</strong>
        <span className="muted">{needsPassword ? "비밀번호 필요" : (STATUS_LABEL[host.status] ?? host.status)}</span>
        <span className="spacer" />
        <span className="muted small">에이전트 {host.agentCount}</span>
      </div>
      <div className="muted small">
        {host.target}
        {host.hostname && host.hostname !== host.label ? ` · ${host.hostname}` : ""}
        {host.version ? ` · v${host.version}` : ""}
      </div>
      <HostHealthLine host={host} />
      {provState.text ? (
        <div className="small host-providers">
          <span className="muted">모델 수: {provState.text}</span>
          {provState.others.map((o) => (
            <span key={o.label} className={o.status === "error" ? "error" : "muted"}>
              {" · "}
              {o.label} {o.status === "loading" ? "불러오는 중" : o.status === "error" ? "오류" : "쓸 수 없음"}
              {o.error ? ` (${o.error.length > 80 ? `${o.error.slice(0, 80)}…` : o.error})` : ""}
            </span>
          ))}
        </div>
      ) : null}
      {host.error && !needsPassword ? <div className="error small">{host.error}</div> : null}
      {admin && host.status === "online" ? <HostAdmin host={host} /> : null}

      {needsPassword ? (
        <PasswordPrompt
          host={host.target}
          incorrect={incorrect || host.authFailure === "incorrect_password"}
          busy={busy}
          onSubmit={(pw) => void run(() => api.updateHost(host.id, { password: pw }))}
        />
      ) : null}

      {editing ? (
        <div className="edit">
          <label>
            이름
            <input value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            비밀번호 변경
            <PasswordInput value={password} onChange={setPassword} placeholder="바꿀 때만 입력" />
          </label>
          <label>
            연결 URI 변경
            <input
              value={connection}
              onChange={(e) => setConnection(e.target.value)}
              placeholder="바꿀 때만 입력 (예: tcp://host:6767)"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <div className="actions">
            <button className="button" onClick={() => setEditing(false)} disabled={busy}>
              취소
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() =>
                void run(() =>
                  api.updateHost(host.id, {
                    label,
                    ...(connection.trim() ? { connection: connection.trim() } : {}),
                    ...(password ? { password } : {}),
                  }),
                ).then((ok) => {
                  if (ok) {
                    setEditing(false);
                    setPassword("");
                    setConnection("");
                  }
                })
              }
            >
              {busy ? "연결 중…" : "저장"}
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          <button
            className="button"
            onClick={() => {
              setLabel(host.label);
              setError(null);
              setEditing(true);
            }}
          >
            수정
          </button>
          {host.status === "online" ? (
            <button className={`button ${admin ? "primary" : ""}`} onClick={() => setAdmin(!admin)} aria-expanded={admin}>
              관리
            </button>
          ) : null}
          {host.status === "online" ? (
            <button className="button" disabled={provState.busy} title="이 호스트의 프로바이더를 다시 찾고 모델 목록을 새로 받습니다" onClick={refreshProviders}>
              {provState.busy ? "새로고침 중…" : "프로바이더 새로고침"}
            </button>
          ) : null}
          <button className="button" disabled={busy} onClick={() => void run(() => api.updateHost(host.id, { enabled: !host.enabled }))}>
            {host.enabled ? "끄기" : "켜기"}
          </button>
          {confirm ? (
            <>
              <span className="error small">허브에서만 삭제</span>
              <button className="button danger" onClick={() => void run(() => api.removeHost(host.id))}>
                삭제
              </button>
              <button className="button" onClick={() => setConfirm(false)}>
                취소
              </button>
            </>
          ) : (
            <button className="button" onClick={() => setConfirm(true)}>
              삭제
            </button>
          )}
        </div>
      )}
      {error && !(needsPassword && incorrect) ? <div className="error small">{error}</div> : null}
    </div>
  );
}
