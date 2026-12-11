import { useEffect, useState } from "react";
import { api } from "../api";
import { passkeyError, passkeysSupported, signInWithPasskey } from "../passkey";

/**
 * 아이디·비밀번호 login. Before an account is set (a new hub), or through "토큰으로 들어가기" when the
 * password is lost, the access token works too; 설정 → 계정 sets the account.
 */
export function Login({ onLogin }: { onLogin: () => void }) {
  const [mode, setMode] = useState<"password" | "token" | null>(null);
  const [hasPasskey, setHasPasskey] = useState(false);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .session()
      .then((s) => (setMode(s.account ? "password" : "token"), setHasPasskey(Boolean(s.passkeys))))
      .catch(() => setMode("password"));
  }, []);

  const ready = mode === "token" ? Boolean(token.trim()) : Boolean(username.trim() && password);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (mode === "token") await api.login(token);
      else await api.loginPassword(username.trim(), password);
      onLogin();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form
        className="panel login-card"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !busy) void submit();
        }}
      >
        <div className="login-brand">
          <img src="./icon.svg" alt="" width={40} height={40} />
          <h1>Paseo 에이전트허브</h1>
        </div>
        {mode === "password" ? (
          <>
            <label>
              아이디
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                disabled={busy}
              />
            </label>
            <label>
              비밀번호
              <span className="password-row">
                <input type={show ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" disabled={busy} />
                <button type="button" className="button" onClick={() => setShow(!show)}>
                  {show ? "숨기기" : "보기"}
                </button>
              </span>
            </label>
          </>
        ) : mode === "token" ? (
          <label>
            접근 토큰
            <span className="password-row">
              <input
                type={show ? "text" : "password"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                disabled={busy}
              />
              <button type="button" className="button" onClick={() => setShow(!show)}>
                {show ? "숨기기" : "보기"}
              </button>
            </span>
          </label>
        ) : (
          <p className="muted small">불러오는 중…</p>
        )}
        {error ? <div className="error small">{error}</div> : null}
        {hasPasskey && passkeysSupported() ? (
          <button
            type="button"
            className="button passkey-login"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              setError(null);
              signInWithPasskey()
                .then(onLogin)
                .catch((e) => setError(passkeyError(e)))
                .finally(() => setBusy(false));
            }}
          >
            패스키로 들어가기 (Face ID)
          </button>
        ) : null}
        <button className="button primary" disabled={busy || !ready}>
          {busy ? "확인 중…" : "들어가기"}
        </button>
        {mode ? (
          <button type="button" className="link-btn small login-switch" onClick={() => (setMode(mode === "token" ? "password" : "token"), setError(null))}>
            {mode === "token" ? "아이디·비밀번호로 들어가기" : "토큰으로 들어가기 (비밀번호를 잊었을 때)"}
          </button>
        ) : null}
      </form>
    </div>
  );
}
