import { useEffect, useRef, useState, type ReactNode } from "react";
import { HostUpdates } from "./HostUpdates";
import { ApiError, api, type AutoLogEntry, type AutoRule, type DirectConnection, type HostInfo } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useLive } from "../live";
import { formatAgo, type Host } from "../types";
import { useNow } from "../hooks";

const STATUS_LABEL: Record<string, string> = {
  online: "온라인",
  connecting: "연결 중",
  offline: "오프라인",
  error: "오류",
  disabled: "꺼짐",
};

const isAuth = (e: unknown): e is ApiError =>
  e instanceof ApiError && (e.code === "password_required" || e.code === "incorrect_password");

export function Hosts() {
  const { hosts } = useLive();
  const [adding, setAdding] = useState<null | "menu" | "direct" | "link">(hosts.length === 0 ? "menu" : null);
  const close = () => setAdding(null);

  return (
    <div className="page narrow">
      <div className="page-header">
        <div>
          <h1>호스트</h1>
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

/** Password prompt shown after the daemon answers "password required" or "incorrect password". */
function PasswordPrompt({
  host,
  incorrect,
  busy,
  onSubmit,
  onCancel,
}: {
  host: string;
  incorrect: boolean;
  busy: boolean;
  onSubmit: (password: string) => void;
  onCancel?: () => void;
}) {
  const [password, setPassword] = useState("");
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), [incorrect]);
  return (
    <form
      className="password-prompt"
      onSubmit={(e) => {
        e.preventDefault();
        if (password) onSubmit(password);
      }}
    >
      <label>
        {host} 비밀번호
        <PasswordInput inputRef={ref} value={password} onChange={setPassword} placeholder="호스트 비밀번호" />
      </label>
      {incorrect ? <div className="error small">비밀번호가 틀립니다.</div> : null}
      <div className="actions">
        {onCancel ? (
          <button type="button" className="button" onClick={onCancel} disabled={busy}>
            취소
          </button>
        ) : null}
        <button className="button primary" disabled={busy || !password}>
          {busy ? "연결 중…" : "연결"}
        </button>
      </div>
    </form>
  );
}

function PasswordInput({
  value,
  onChange,
  placeholder,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  inputRef?: React.Ref<HTMLInputElement>;
}) {
  const [show, setShow] = useState(false);
  return (
    <span className="password-row">
      <input
        ref={inputRef}
        type={show ? "text" : "password"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
      />
      <button
        type="button"
        className="button"
        onClick={() => setShow((v) => !v)}
        aria-label={show ? "비밀번호 숨기기" : "비밀번호 보기"}
      >
        {show ? "숨기기" : "보기"}
      </button>
    </span>
  );
}

function Failure({ endpoint, error }: { endpoint: string; error: ApiError | Error }) {
  const detail = error instanceof ApiError ? error.detail : null;
  return (
    <div className="failure">
      <strong>{endpoint}에 연결하지 못했습니다.</strong>
      <div>{error.message}</div>
      {detail && detail !== error.message ? <div className="muted small">상세: {detail}</div> : null}
    </div>
  );
}

function FormShell({ title, helper, onBack, children }: { title: string; helper: string; onBack: () => void; children: ReactNode }) {
  return (
    <div className="panel">
      <div className="panel-title">
        <button className="link-button" onClick={onBack} aria-label="뒤로">
          ←
        </button>
        <h3>{title}</h3>
      </div>
      <p className="muted small">{helper}</p>
      {children}
    </div>
  );
}

function DirectForm({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const [host, setHost] = useState("");
  const [port, setPort] = useState("6767");
  const [useTls, setUseTls] = useState(false);
  const [password, setPassword] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [uri, setUri] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | Error | null>(null);
  const [prompt, setPrompt] = useState<null | { incorrect: boolean }>(null);

  const endpoint = advanced && uri.trim() ? uri.trim().replace(/[?#].*$/, "") : `${host.trim() || "localhost"}:${port.trim() || "6767"}`;

  const connect = async (pw: string) => {
    setBusy(true);
    setError(null);
    try {
      if (advanced && uri.trim()) {
        let connection = uri.trim();
        if (pw) {
          const url = new URL(connection);
          url.searchParams.set("password", pw);
          connection = url.toString();
        }
        await api.addHost({ connection });
      } else {
        const direct: DirectConnection = { host: host.trim(), port: Number(port.trim() || "6767"), useTls };
        if (pw) direct.password = pw;
        await api.addHost({ direct });
      }
      onDone();
    } catch (e) {
      if (isAuth(e)) {
        setPrompt({ incorrect: e.code === "incorrect_password" });
      } else {
        setPrompt(null);
        setError(e as Error);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormShell title="직접 연결" helper="Paseo 서버 주소를 입력하세요. 허브 서버에서 접속할 수 있는 주소여야 합니다." onBack={onBack}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setPrompt(null);
          void connect(password);
        }}
      >
        {!advanced ? (
          <>
            <div className="port-row">
              <label className="grow">
                호스트
                <input
                  value={host}
                  onChange={(e) => setHost(e.target.value)}
                  placeholder="localhost"
                  autoComplete="off"
                  spellCheck={false}
                  autoFocus
                  disabled={busy}
                />
              </label>
              <label className="port">
                포트
                <input value={port} onChange={(e) => setPort(e.target.value)} placeholder="6767" inputMode="numeric" disabled={busy} />
              </label>
            </div>
            <label className="checkbox">
              <input type="checkbox" checked={useTls} onChange={(e) => setUseTls(e.target.checked)} disabled={busy} />
              SSL 사용
            </label>
          </>
        ) : (
          <label>
            연결 URI
            <input
              value={uri}
              onChange={(e) => setUri(e.target.value)}
              placeholder="tcp://10.0.0.5:6767"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
        )}
        <label>
          비밀번호
          <PasswordInput value={password} onChange={setPassword} placeholder="선택" />
        </label>
        <button
          type="button"
          className="link-button small"
          onClick={() => {
            if (!advanced && host.trim()) {
              const url = new URL(`tcp://${host.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")}:${port.trim() || "6767"}`);
              if (useTls) url.searchParams.set("ssl", "true");
              setUri(url.toString());
            }
            setAdvanced((v) => !v);
          }}
        >
          {advanced ? "고급 숨기기" : "고급 보기"}
        </button>
        {!prompt ? (
          <div className="actions">
            <button type="button" className="button" onClick={onBack} disabled={busy}>
              취소
            </button>
            <button className="button primary" disabled={busy || (advanced ? !uri.trim() : !host.trim())}>
              {busy ? "연결 중…" : "연결"}
            </button>
          </div>
        ) : null}
      </form>
      {prompt ? (
        <PasswordPrompt
          host={endpoint}
          incorrect={prompt.incorrect}
          busy={busy}
          onSubmit={(pw) => {
            setPassword(pw);
            void connect(pw);
          }}
          onCancel={() => setPrompt(null)}
        />
      ) : null}
      {error ? <Failure endpoint={endpoint} error={error} /> : null}
    </FormShell>
  );
}

function LinkForm({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState<null | { incorrect: boolean }>(null);

  const pair = async (password?: string) => {
    const value = link.trim();
    if (!value.includes("#offer=") && !value.includes("#connect=") && !value.startsWith("relay://")) {
      setError("페어링 링크를 붙여넣으세요 (.../#offer=...)");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.addHost({ connection: value, ...(password ? { password } : {}) });
      onDone();
    } catch (e) {
      if (isAuth(e)) setPrompt({ incorrect: e.code === "incorrect_password" });
      else setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormShell
      title="페어링 링크 붙여넣기"
      helper="Paseo 앱이나 paseo pair 명령의 페어링 링크를 붙여넣으세요. Paseo 릴레이를 거쳐 연결하므로 허브가 다른 네트워크에 있어도 됩니다."
      onBack={onBack}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void pair();
        }}
      >
        <label>
          페어링 링크
          <input
            value={link}
            onChange={(e) => setLink(e.target.value)}
            placeholder="https://app.paseo.sh/#offer=..."
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={busy}
          />
        </label>
        {error ? <div className="error small">{error}</div> : null}
        <div className="actions">
          <button type="button" className="button" onClick={onBack} disabled={busy}>
            취소
          </button>
          <button className="button primary" disabled={busy || !link.trim()}>
            {busy ? "페어링 중…" : "페어링"}
          </button>
        </div>
      </form>
      {prompt ? (
        <PasswordPrompt
          host="이 서버"
          incorrect={prompt.incorrect}
          busy={busy}
          onSubmit={(pw) => void pair(pw)}
          onCancel={() => setPrompt(null)}
        />
      ) : null}
    </FormShell>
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

const since = (iso: string | null) => {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return m < 60 ? `${m}분` : m < 2880 ? `${Math.round(m / 60)}시간` : `${Math.round(m / 1440)}일`;
};

/** Daemon version, uptime and providers, with update checks, updates and restart. */
function HostAdmin({ host }: { host: Host }) {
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
function HostHealthLine({ host }: { host: Host }) {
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
