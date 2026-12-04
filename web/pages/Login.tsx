import { useState } from "react";
import { api } from "../api";

export function Login({ onLogin }: { onLogin: () => void }) {
  const [token, setToken] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.login(token);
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
          if (token.trim()) void submit();
        }}
      >
        <div className="login-brand">
          <img src="./icon.svg" alt="" width={40} height={40} />
          <h1>에이전트 허브</h1>
        </div>
        <p className="muted small">접근 토큰을 입력하세요. 서버를 처음 시작할 때 로그에 출력되고, 데이터 폴더의 token 파일에 저장됩니다.</p>
        <label>
          접근 토큰
          <span className="password-row">
            <input
              type={show ? "text" : "password"}
              value={token}
              onChange={(e) => setToken(e.target.value)}
              autoComplete="current-password"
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
        {error ? <div className="error small">{error}</div> : null}
        <button className="button primary" disabled={busy || !token.trim()}>
          {busy ? "확인 중…" : "들어가기"}
        </button>
      </form>
    </div>
  );
}
