import { useEffect, useRef, useState, type ReactNode } from "react";
import { ApiError, api, type DirectConnection } from "../../api";

export const isAuth = (e: unknown): e is ApiError =>
  e instanceof ApiError && (e.code === "password_required" || e.code === "incorrect_password");

/** Password prompt shown after the daemon answers "password required" or "incorrect password". */
export function PasswordPrompt({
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

export function PasswordInput({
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

export function Failure({ endpoint, error }: { endpoint: string; error: ApiError | Error }) {
  const detail = error instanceof ApiError ? error.detail : null;
  return (
    <div className="failure">
      <strong>{endpoint}에 연결하지 못했습니다.</strong>
      <div>{error.message}</div>
      {detail && detail !== error.message ? <div className="muted small">상세: {detail}</div> : null}
    </div>
  );
}

export function FormShell({ title, helper, onBack, children }: { title: string; helper: string; onBack: () => void; children: ReactNode }) {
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

export function DirectForm({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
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

export function LinkForm({ onDone, onBack }: { onDone: () => void; onBack: () => void }) {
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

