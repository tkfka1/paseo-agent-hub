/**
 * AI 도구: for each host, which AI tools (Claude Code, Codex, …) it has, whether there is a newer
 * version, and a button to install or update one. The hub runs only the commands it shows here
 * (server/tools.ts); installing asks first.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type HostTools, type McodexAccount, type ToolJob, type ToolRow, type ToolsView } from "../api";
import { LoginPanel } from "../components/LoginPanel";
import type { ProviderInfo } from "../types";
import { FleetBar, ToolHistory } from "./tools/Fleet";
import { BrowserHostLine } from "./tools/BrowserHost";
import { PluginsPanel } from "./tools/Plugins";
import { ModelHints } from "./tools/Hints";
import { modelHints, type HintHost } from "../modelHints";

type Ask = { key: string; text: string; run: () => void };
const keyOf = (hostId: string, tool: string) => `${hostId}:${tool}`;

export function Tools({ focus }: { focus?: string } = {}) {
  const [view, setView] = useState<ToolsView | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The jobs the page knows about, newest state; a row shows the one for its host and tool. */
  const [jobs, setJobs] = useState<Map<string, ToolJob>>(new Map());
  const [ask, setAsk] = useState<Ask | null>(null);
  const [bulk, setBulk] = useState<{ hostId: string; done: number; total: number } | null>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);
  // The models each host lists, to see which ones a host lacks (see modelHints.ts).
  /** An update of every host is running: one at a time on a host, so the single buttons wait. */
  const [fleetRunning, setFleetRunning] = useState(false);
  const [catalogs, setCatalogs] = useState<Record<string, ProviderInfo[]>>({});

  const merge = (list: ToolJob[]) =>
    setJobs((old) => {
      const next = new Map(old);
      // Newest first, so the first one seen for a tool is its latest.
      const seen = new Set<string>();
      for (const j of list) {
        const k = keyOf(j.hostId, j.tool);
        if (seen.has(k)) continue;
        seen.add(k);
        next.set(k, j);
      }
      return next;
    });
  const load = useCallback(async () => {
    const v = await api.tools();
    if (!alive.current) return;
    setView(v);
    merge(v.hosts.flatMap((h) => h.tools.flatMap((t) => (t.job ? [t.job] : []))));
  }, []);
  const check = useCallback(async (hostId?: string) => {
    setChecking(true);
    setError(null);
    try {
      const v = await api.checkTools(hostId);
      if (!alive.current) return;
      setView(v);
      merge(v.hosts.flatMap((h) => h.tools.flatMap((t) => (t.job ? [t.job] : []))));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (alive.current) setChecking(false);
    }
  }, []);

  // What the hosts have comes first (fast); then they are asked about newer versions.
  useEffect(() => {
    void load()
      .catch((e) => setError((e as Error).message))
      .then(() => check());
  }, [load, check]);

  // While something is installing, look at the jobs now and then; when one ends, read the hosts again.
  const running = fleetRunning || [...jobs.values()].some((j) => j.status === "running");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => {
      void api
        .toolJobs()
        .then(({ jobs: list }) => {
          if (!alive.current) return;
          const before = new Set([...jobs.values()].filter((j) => j.status === "running").map((j) => j.id));
          merge(list);
          if (list.some((j) => before.has(j.id) && j.status !== "running")) void load().catch(() => undefined);
        })
        .catch(() => undefined);
    }, 1500);
    return () => clearInterval(t);
  }, [running, jobs, load]);

  const start = async (hostId: string, tool: string, kind: "install" | "update") => {
    setAsk(null);
    setError(null);
    try {
      const { job } = await (kind === "install" ? api.installTool(hostId, tool) : api.updateTool(hostId, tool));
      merge([job]);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** One after another: the host can only do one at a time. */
  const updateAll = async (host: HostTools) => {
    const todo = host.tools.filter((t) => t.update === "available" && t.updateVia);
    setAsk(null);
    setBulk({ hostId: host.hostId, done: 0, total: todo.length });
    for (const [i, t] of todo.entries()) {
      try {
        const { job } = await api.updateTool(host.hostId, t.id);
        merge([job]);
        for (;;) {
          await new Promise((r) => setTimeout(r, 1500));
          const { jobs: list } = await api.toolJobs();
          merge(list);
          if (list.find((j) => j.id === job.id)?.status !== "running") break;
        }
      } catch (e) {
        setError((e as Error).message);
        break;
      }
      if (!alive.current) return;
      setBulk({ hostId: host.hostId, done: i + 1, total: todo.length });
    }
    setBulk(null);
    await load().catch(() => undefined);
  };

  /** A host's own Paseo is updated by the hub as a job (it follows the host until it is back with a newer version). */
  const updatePaseo = (host: HostTools) => {
    setAsk(null);
    setError(null);
    api.updatePaseo(host.hostId).then((r) => merge([r.job]), (e) => setError((e as Error).message));
  };

  const online = (view?.hosts ?? []).filter((h) => h.online).map((h) => h.hostId).join(",");
  useEffect(() => {
    for (const id of online ? online.split(",") : []) {
      void api.providers(id).then((list) => alive.current && setCatalogs((c) => ({ ...c, [id]: list })), () => undefined);
    }
  }, [online, view?.checkedAt]);
  const hints = (() => {
    const hosts: HintHost[] = (view?.hosts ?? [])
      .filter((h) => h.online && catalogs[h.hostId])
      .map((h) => ({
        hostId: h.hostId,
        label: h.label,
        paseo: h.paseo?.version ?? null,
        tools: Object.fromEntries(h.tools.map((t) => [t.id, t.version])),
        models: Object.fromEntries(catalogs[h.hostId].filter((p) => p.models.length).map((p) => [p.provider, p.models.map((m) => ({ id: m.id, label: m.label ?? m.id }))])),
      }));
    return modelHints(hosts);
  })();

  const updates = (view?.hosts ?? []).reduce((n, h) => n + h.tools.filter((t) => t.update === "available").length + (h.paseo?.behind ? 1 : 0), 0);

  return (
    <div className="page narrow tools-page">
      <div className="page-header">
        <h1 className="hk-visually-hidden">AI 도구</h1>
      </div>
      <div className="tools-bar">
        <span className="muted small">{!view ? "불러오는 중…" : checking ? "새 버전을 확인하는 중…" : updates ? `새 버전 ${updates}개` : view.checkedAt ? "모두 최신입니다" : ""}</span>
        <span className="spacer" />
        <button type="button" className="button small" disabled={checking || !view} onClick={() => void check()}>
          {checking ? "확인 중…" : "새 버전 확인"}
        </button>
      </div>
      <FleetBar view={view} busy={running || !!bulk} onFinished={() => void load().catch(() => undefined)} onRunning={setFleetRunning} />
      {error ? <div className="error small tools-error">{error}</div> : null}
      {view?.hosts.map((host) => (
        <section key={host.hostId} className={`panel tools-host ${host.online ? "" : "offline"}`} aria-label={host.label}>
          <div className="tools-host-head">
            <strong>{host.label}</strong>
            {!host.online ? <span className="muted small">오프라인</span> : null}
            {host.error ? <span className="error small">{host.error}</span> : null}
            <span className="spacer" />
            {host.online && host.tools.some((t) => t.update === "available" && t.updateVia) ? (
              bulk?.hostId === host.hostId ? (
                <span className="small muted">모두 업데이트하는 중 {bulk.done}/{bulk.total}</span>
              ) : ask?.key === `all:${host.hostId}` ? (
                <ConfirmLine ask={ask} onCancel={() => setAsk(null)} />
              ) : (
                <button
                  type="button"
                  className="button small"
                  disabled={running || !!bulk}
                  onClick={() => setAsk({ key: `all:${host.hostId}`, text: "새 버전이 있는 도구를 차례로 모두 업데이트합니다.", run: () => void updateAll(host) })}
                >
                  새 버전 모두 업데이트
                </button>
              )
            ) : null}
          </div>
          {host.paseo ? (
            <div className="tool-row">
              <span className="tool-name">Paseo</span>
              <span className="tool-ver muted small">v{host.paseo.version ?? "?"}</span>
              {host.paseo.behind ? <span className="tool-new small">→ v{host.paseo.latest}</span> : <span className="muted small">{host.paseo.latest ? "최신" : ""}</span>}
              <span className="spacer" />
              {jobs.get(keyOf(host.hostId, "paseo"))?.status === "running" ? (
                <span className="small tool-doing">업데이트하는 중… (몇 분 걸릴 수 있습니다)</span>
              ) : host.paseo.behind ? (
                ask?.key === `paseo:${host.hostId}` ? (
                  <ConfirmLine ask={ask} onCancel={() => setAsk(null)} />
                ) : (
                  <button type="button" className="button small" disabled={running} onClick={() => setAsk({ key: `paseo:${host.hostId}`, text: host.running > 0 ? `Paseo를 업데이트하면 잠시 끊기고, 지금 실행 중인 에이전트 ${host.running}개가 멈춥니다.` : "Paseo를 업데이트하면 잠시 끊깁니다.", run: () => updatePaseo(host) })}>
                    업데이트
                  </button>
                )
              ) : null}
            </div>
          ) : null}
          {(() => {
            const j = jobs.get(keyOf(host.hostId, "paseo"));
            const fresh = j && j.status !== "running" && Date.now() - Date.parse(j.finishedAt ?? j.startedAt) < 10 * 60_000;
            return fresh ? (
              <div className={`small ${j.status === "failed" ? "error" : "ok-text"}`} role="status">
                {j.message}
              </div>
            ) : null;
          })()}
          <ModelHints
            host={host}
            hints={hints.filter((h) => h.hostId === host.hostId)}
            busy={running || !!bulk}
            onPaseo={() => setAsk({ key: `paseo:${host.hostId}`, text: host.running > 0 ? `Paseo를 업데이트하면 잠시 끊기고, 지금 실행 중인 에이전트 ${host.running}개가 멈춥니다.` : "Paseo를 업데이트하면 잠시 끊깁니다.", run: () => updatePaseo(host) })}
            onTool={(tool) => void start(host.hostId, tool, "update")}
          />
          {host.tools.map((t) => (
            <ToolLine key={t.id} host={host} tool={t} job={jobs.get(keyOf(host.hostId, t.id)) ?? t.job} ask={ask} setAsk={setAsk} start={start} busy={running || !!bulk} onJob={(j) => merge([j])} focus={focus === t.id} />
          ))}
        </section>
      ))}
      {view && !view.hosts.length ? <p className="muted center">연결된 호스트가 없습니다.</p> : null}
      <BrowserHostLine open={focus === "browser"} />
      <PluginsPanel hosts={(view?.hosts ?? []).map((h) => ({ id: h.hostId, label: h.label, online: h.online }))} />
      <ToolHistory view={view} refresh={jobs.size + (view?.checkedAt ? 1 : 0)} />
      <p className="muted small tools-note">설치는 호스트에서 npm으로 합니다(호스트에 Node.js가 있어야 합니다). 한 호스트에서는 한 번에 하나씩 합니다.</p>
    </div>
  );
}

function ConfirmLine({ ask, onCancel }: { ask: Ask; onCancel: () => void }) {
  return (
    <span className="tool-confirm small">
      <span>{ask.text}</span>
      <button type="button" className="button small danger" onClick={ask.run}>
        실행
      </button>
      <button type="button" className="button small" onClick={onCancel}>
        취소
      </button>
    </span>
  );
}

function ToolLine({ host, tool: t, job, ask, setAsk, start, busy, onJob, focus = false }: { host: HostTools; tool: ToolRow; job: ToolJob | null; ask: Ask | null; setAsk: (a: Ask | null) => void; start: (hostId: string, tool: string, kind: "install" | "update") => Promise<void>; busy: boolean; onJob: (job: ToolJob) => void; focus?: boolean }) {
  const key = keyOf(host.hostId, t.id);
  // mCodex: its accounts, to sign one in again.
  // Opened from a "다시 로그인" link elsewhere (#/tools/mcodex): the accounts are shown right away.
  const [accountsOpen, setAccountsOpen] = useState(focus && t.installed);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focus && t.installed) rowRef.current?.scrollIntoView({ block: "center" });
  }, [focus, t.installed]);
  const loginJob = job?.kind === "login" ? job : null;
  const [loginError, setLoginError] = useState<string | null>(null);
  const signIn = (relogin = false) => {
    setLoginError(null);
    api.loginTool(host.hostId, t.id, relogin).then((r) => onJob(r.job), (e) => setLoginError((e as Error).message));
  };
  const doing = job?.status === "running";
  const recent = job && job.status !== "running" && Date.now() - Date.parse(job.finishedAt ?? job.startedAt) < 30 * 60_000 ? job : null;
  const log = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [job?.output]);
  const action = (kind: "install" | "update") =>
    setAsk({
      key,
      text: kind === "install" ? `${host.label}에서 실행: ${t.installLine}` : t.updateVia === "daemon" ? `${host.label}의 ${t.label}를 호스트의 업데이트 기능으로 업데이트합니다.` : `${host.label}에서 실행: ${t.updateLine}`,
      run: () => void start(host.hostId, t.id, kind),
    });
  return (
    <div ref={rowRef} className={`tool-row-wrap ${doing ? "doing" : ""}`} data-tool={t.id}>
      <div className="tool-row">
        <span className="tool-name">{t.label}</span>
        {t.installed ? (
          <>
            <span className="tool-ver muted small">{t.version ? `v${t.version}` : "설치됨"}</span>
            {t.update === "available" ? <span className="tool-new small">→ v{t.latest ?? "새 버전"}</span> : t.update === "current" ? <span className="muted small">최신</span> : null}
          </>
        ) : (
          <span className="muted small">설치 안 됨</span>
        )}
        <span className="spacer" />
        {!host.online ? null : doing ? (
          <span className="small tool-doing">{job?.kind === "install" ? "설치하는 중…" : job?.kind === "login" ? "로그인 기다리는 중…" : "업데이트하는 중…"}</span>
        ) : ask?.key === key ? (
          <ConfirmLine ask={ask} onCancel={() => setAsk(null)} />
        ) : !t.installed && t.canInstall ? (
          <button type="button" className="button small primary" disabled={busy} onClick={() => action("install")}>
            설치
          </button>
        ) : t.installed && t.update === "available" && t.updateVia ? (
          <button type="button" className="button small primary" disabled={busy} onClick={() => action("update")}>
            업데이트
          </button>
        ) : !t.installed && t.note ? (
          <span className="muted small">{t.note}</span>
        ) : !t.installed && t.docs ? (
          <a className="small" href={t.docs} target="_blank" rel="noopener noreferrer">
            설치 방법
          </a>
        ) : t.installed && t.update === "available" ? (
          <span className="muted small">허브에서 업데이트할 수 없음</span>
        ) : null}
        {t.installed && t.canLogin && host.online && !doing ? (
          <button type="button" className="button small" disabled={busy} onClick={() => signIn()}>
            로그인
          </button>
        ) : null}
        {t.id === "mcodex" && t.installed && host.online ? (
          <button type="button" className={`button small ${accountsOpen ? "on" : ""}`} aria-expanded={accountsOpen} onClick={() => setAccountsOpen(!accountsOpen)}>
            계정
          </button>
        ) : null}
      </div>
      {t.id === "mcodex" && (accountsOpen || loginJob?.status === "running") ? <McodexAccounts host={host} job={loginJob} busy={busy} onJob={onJob} /> : null}
      {t.id !== "mcodex" && loginJob ? (
        <LoginPanel
          job={loginJob}
          onJob={onJob}
          onRelogin={() => setAsk({ key, text: `${t.label}에서 로그아웃한 뒤 다시 로그인합니다. 이 호스트의 ${t.label}가 잠시 로그아웃됩니다.`, run: () => signIn(true) })}
        />
      ) : null}
      {loginError ? <div className="error small">{loginError}</div> : null}
      {!loginJob && (doing || (recent && recent.status === "failed") || (recent && recent.output)) ? (
        <details className={`tool-log ${recent?.status === "failed" ? "failed" : ""}`} open={doing || recent?.status === "failed"}>
          <summary className="small">
            {doing ? "진행 상황" : recent?.status === "failed" ? <span className="error">실패: {recent.message}</span> : <span className="ok-text">{recent?.message ?? "끝났습니다"}</span>}
          </summary>
          <pre ref={log} className="tool-output">{(job?.output ?? "").trim() || "…"}</pre>
        </details>
      ) : null}
    </div>
  );
}

/**
 * mCodex's accounts on a host, and signing one in again from here: the host starts a device-code
 * login and the page shows its link and code, to open and enter on any device (this phone too).
 */
function McodexAccounts({ host, job, busy, onJob }: { host: HostTools; job: ToolJob | null; busy: boolean; onJob: (job: ToolJob) => void }) {
  const [accounts, setAccounts] = useState<McodexAccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const running = job?.status === "running";
  const load = useCallback(() => {
    setError(null);
    api.mcodexAccounts(host.hostId).then((r) => setAccounts(r.accounts), (e) => setError((e as Error).message));
  }, [host.hostId]);
  useEffect(() => load(), [load]);
  // When a login ends, read the accounts again.
  const finished = job && job.status !== "running" ? job.id : null;
  useEffect(() => {
    if (!finished) return;
    load();
    window.dispatchEvent(new Event("agent-hub:usage-changed"));
  }, [finished, load]);
  const login = (n: number) => {
    setError(null);
    api.mcodexLogin(host.hostId, n).then((r) => onJob(r.job), (e) => setError((e as Error).message));
  };
  const addAccount = () => {
    setError(null);
    api.mcodexLogin(host.hostId).then((r) => onJob(r.job), (e) => setError((e as Error).message));
  };
  // Deleting asks first, names the account, and cannot be undone from here.
  const [deleting, setDeleting] = useState<number | null>(null);
  const [removing, setRemoving] = useState(false);
  const [canMenu, setCanMenu] = useState(false);
  const remove = (a: McodexAccount) => {
    setError(null);
    setRemoving(true);
    api
      .mcodexDelete(host.hostId, a.number, a.email ?? "")
      .then(() => {
        setDeleting(null);
        load();
        window.dispatchEvent(new Event("agent-hub:usage-changed"));
      })
      .catch((e) => {
        setError((e as Error).message);
        // A version of mcodex the hub cannot delete from: its own menu is the way left.
        setCanMenu(/이 버전|찾지 못했/.test((e as Error).message));
      })
      .finally(() => setRemoving(false));
  };
  const manage = () => {
    setError(null);
    api.mcodexManage(host.hostId).then((r) => onJob(r.job), (e) => setError((e as Error).message));
  };
  // Signed in as another OpenAI account than the one asked for: that is not a re-login but another account.
  const wrongIdentity = job?.status === "failed" && /does not match the account requested/i.test(job.output);
  // Off: left out of the rotation without signing in; on again whenever wanted.
  const [switching, setSwitching] = useState<number | null>(null);
  const turn = (n: number, paused: boolean) => {
    setError(null);
    setSwitching(n);
    api
      .mcodexPause(host.hostId, n, paused)
      .then(() => {
        load();
        window.dispatchEvent(new Event("agent-hub:usage-changed"));
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setSwitching(null));
  };
  return (
    <div className="mcodex-accounts">
      {job ? <LoginPanel job={job} onJob={onJob} /> : null}
      {wrongIdentity ? (
        <div className="login-panel small" role="status">
          <span>
            <b>다시 로그인은 같은 OpenAI 계정으로만 됩니다.</b> 다른 계정으로 바꾸려면 새 계정을 추가하고, 쓰지 않을 옛 계정은 아래 목록에서 삭제하세요.
          </span>
          <span className="tool-actions">
            <button type="button" className="button small primary" disabled={busy || running} onClick={addAccount}>
              다른 계정으로 추가
            </button>
          </span>
        </div>
      ) : null}
      {error ? <div className="error small">{error}</div> : null}
      {!accounts && !error ? <div className="muted small">계정을 읽는 중…</div> : null}
      {accounts?.length === 0 ? <div className="muted small">등록된 계정이 없습니다.</div> : null}
      {accounts?.map((a) => (
        <div key={a.number} className="mcodex-account" data-account={a.number}>
          <span className="mcodex-name">{a.label}</span>
          {a.plan ? <span className="muted small">{a.plan}</span> : null}
          {a.current ? <span className="muted small">사용 중</span> : null}
          {!a.enabled ? <span className="muted small">꺼짐</span> : null}
          <span className={`small ${a.paused ? "muted" : a.needsLogin ? "error" : "ok-text"}`} title={a.reason ?? undefined}>
            {a.paused ? "꺼 둠" : a.needsLogin ? "로그인 필요" : "정상"}
          </span>
          <span className="spacer" />
          <button type="button" className="button small" disabled={switching !== null} title={a.paused ? "다시 돌려쓰기에 넣습니다" : "로그인하지 않고 이 계정을 돌려쓰기에서 뺍니다"} onClick={() => turn(a.number, !a.paused)}>
            {a.paused ? "켜기" : "끄기"}
          </button>
          {a.paused ? null : (
            <button type="button" className={`button small ${a.needsLogin ? "primary" : ""}`} disabled={busy || running} onClick={() => login(a.number)}>
              다시 로그인
            </button>
          )}
          {deleting === a.number ? (
            <span className="tool-confirm small">
              <span>{a.label}을(를) 지웁니다. 되돌릴 수 없습니다 (호스트에 계정 파일 사본은 남깁니다).</span>
              <button type="button" className="button small danger" disabled={removing} onClick={() => remove(a)}>
                {removing ? "지우는 중…" : "지우기"}
              </button>
              <button type="button" className="button small" disabled={removing} onClick={() => setDeleting(null)}>
                취소
              </button>
            </span>
          ) : (
            <button type="button" className="button small" disabled={busy || running || removing} onClick={() => setDeleting(a.number)}>
              삭제
            </button>
          )}
        </div>
      ))}
      {canMenu ? (
        <div className="muted small">
          이 버전의 mCodex는 허브에서 지울 수 없습니다.{" "}
          <button type="button" className="link-btn" onClick={manage}>
            mCodex 계정 메뉴 열기
          </button>
        </div>
      ) : null}
      <div className="mcodex-add tool-actions">
        <button type="button" className="button small" disabled={busy || running} onClick={() => addAccount()}>
          + 계정 추가
        </button>
      </div>
    </div>
  );
}
