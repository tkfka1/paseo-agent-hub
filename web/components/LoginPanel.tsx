import { useState } from "react";
import { api, type ToolJob } from "../api";
import { copyText } from "./Copy";
import { lazyNamed } from "../lazy";

const LiveTerminal = lazyNamed<{ hostId: string; terminalId: string; onGone: () => void }>(() => import("./TerminalPanel"), "LiveTerminal");

/**
 * A sign-in on a host, as the page shows it: the link to open, the code to enter (or the box to paste
 * the code the page shows), a terminal for tools that ask their own questions, and a way out.
 * The host runs the tool's own login command; this only shows what it printed.
 */
export function LoginPanel({ job, onJob, onRelogin }: { job: ToolJob; onJob: (job: ToolJob) => void; onRelogin?: () => void }) {
  const info = job.login;
  const running = job.status === "running";
  const [error, setError] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [sent, setSent] = useState(false);
  const [copied, setCopied] = useState<"url" | "code" | null>(null);
  const [terminal, setTerminal] = useState(info?.mode === "terminal");
  if (!info) return null;
  const copy = (what: "url" | "code", text: string) => void copyText(text).then((ok) => ok && (setCopied(what), setTimeout(() => setCopied(null), 1500)));
  const send = () => {
    const text = pasted.trim();
    if (!text) return;
    setError(null);
    api.sendLoginInput(job.id, text).then(
      () => (setPasted(""), setSent(true), setTimeout(() => setSent(false), 4000)),
      (e) => setError((e as Error).message),
    );
  };
  const cancel = () => api.cancelToolJob(job.id).then((r) => onJob(r.job), (e) => setError((e as Error).message));
  if (!running) {
    const ended = Date.now() - Date.parse(job.finishedAt ?? job.startedAt) < 10 * 60_000;
    if (!ended) return null;
    return (
      <div className="login-panel" data-login={job.tool}>
        <div className={`small ${job.status === "failed" ? "error" : "ok-text"}`} role="status">
          {job.status === "failed" && info.signedIn ? `${info.label}은(는) 이미 로그인돼 있습니다. 다시 로그인하려면 먼저 로그아웃해야 합니다.` : job.message}
        </div>
        {job.status === "failed" && !info.signedIn && job.output.trim() ? (
          <details className="tool-log failed" open>
            <summary className="small">호스트에 찍힌 출력</summary>
            <pre className="tool-output">{job.output.trim()}</pre>
          </details>
        ) : null}
        {job.status === "failed" && info.signedIn && onRelogin ? (
          <button type="button" className="button small danger" onClick={onRelogin}>
            로그아웃하고 다시 로그인
          </button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="login-panel" data-login={job.tool} role="status">
      <strong className="small">{info.label} 로그인</strong>
      {info.hint ? <div className="muted small">{info.hint}</div> : null}
      {info.url ? (
        <div className="login-step">
          <span>1. 이 주소를 엽니다</span>
          <a className="button small primary" href={info.url} target="_blank" rel="noopener noreferrer">
            주소 열기
          </a>
          <button type="button" className="button small" onClick={() => copy("url", info.url!)}>
            {copied === "url" ? "복사함" : "주소 복사"}
          </button>
          <div className="login-url muted small">{info.url}</div>
        </div>
      ) : info.mode !== "terminal" ? (
        <span className="muted small">호스트에서 로그인 주소를 받는 중…</span>
      ) : null}
      {info.code ? (
        <div className="login-step login-code">
          <span>2. 이 코드를 넣습니다</span>
          <b>{info.code}</b>
          <button type="button" className="button small" onClick={() => copy("code", info.code!)}>
            {copied === "code" ? "복사함" : "복사"}
          </button>
        </div>
      ) : null}
      {info.mode === "paste" && info.url ? (
        <div className="login-step login-paste">
          <span>2. 로그인한 뒤 페이지에 나온 코드를 여기에 붙여넣습니다</span>
          <div className="login-paste-row">
            <input value={pasted} onChange={(e) => setPasted(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && send()} placeholder="코드 붙여넣기" autoComplete="off" autoCapitalize="off" spellCheck={false} />
            <button type="button" className="button small primary" disabled={!pasted.trim()} onClick={send}>
              보내기
            </button>
          </div>
          {sent ? <span className="muted small">보냈습니다. 맞으면 곧 끝납니다.</span> : null}
        </div>
      ) : null}
      <div className="muted small">{info.mode === "terminal" ? "끝나면 이 창이 스스로 바뀝니다." : "로그인을 마치면 이 창이 스스로 바뀝니다. 코드는 다른 사람에게 보여 주지 마세요."}</div>
      {info.terminalId ? (
        <>
          <button type="button" className="link-btn small" aria-expanded={terminal} onClick={() => setTerminal(!terminal)}>
            {terminal ? "터미널 접기" : "터미널 보기"}
          </button>
          {terminal ? (
            <div className="login-terminal">
              <LiveTerminal hostId={job.hostId} terminalId={info.terminalId} onGone={() => undefined} />
            </div>
          ) : null}
        </>
      ) : null}
      {error ? <div className="error small">{error}</div> : null}
      <button type="button" className="button small login-cancel" onClick={() => void cancel()}>
        로그인 안 하고 취소
      </button>
    </div>
  );
}
