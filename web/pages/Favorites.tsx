import { useEffect, useMemo, useState } from "react";
import { api, type FavoritesConfig } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { useLive } from "../live";
import { agentHref, href } from "../router";
import { bucketOf, formatAgo, lastActivity, statusLabel, turnTiming, type Agent, type ProviderInfo, quotaLabel } from "../types";
import { AgentPage } from "./AgentPage";
import { useReorder } from "../reorder";
import { PaneIcon } from "../components/PaneIcon";
import { BulkSend, ControllerSettings, FavDetail, RouteEditor } from "./FavoritesExtras";

/**
 * Favorite agents: one line each in the middle, and on the right the chat with the controller agent
 * that looks after them.
 */
export function FavoritesPage() {
  const { agents, hosts, boards, controller: requests } = useLive();
  const now = useNow(30_000);
  const byKey = useMemo(() => new Map(agents.map((a) => [`${a.hostId}:${a.id}`, a])), [agents]);
  const hostLabel = useMemo(() => new Map(hosts.map((h) => [h.id, h.label])), [hosts]);
  const list = (boards.favorites ?? []).map((k) => byKey.get(k)).filter((a): a is Agent => !!a && !a.archivedAt);
  const { rowProps } = useReorder(boards.favorites ?? [], (next) => void api.orderFavorites(next), "favorites-page");
  const controllerKey = boards.controller ?? null;
  const controller = controllerKey ? byKey.get(controllerKey) : undefined;
  /** Saved controllers (switch between them with the tabs above the chat). */
  const saved = boards.controllers ?? (controllerKey ? [controllerKey] : []);
  /** "+ 추가": make or pick another controller; the shown one stays until then. */
  const [changing, setChanging] = useState(false);
  const nameOf = (key: string) => byKey.get(key)?.title || "(제목 없음)";
  const [msg, setMsg] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const flip = (set: Set<string>, k: string) => {
    const next = new Set(set);
    next.has(k) ? next.delete(k) : next.add(k);
    return next;
  };
  // Changes show at once; the hub's copy replaces them when it arrives.
  const [pendingCfg, setPendingCfg] = useState<Partial<FavoritesConfig> | null>(null);
  const base = requests.config ?? { notify: true, notifyKinds: { finished: true, error: true, permission: true }, rules: [], scopes: {}, routes: [] };
  const config: FavoritesConfig = pendingCfg ? { ...base, ...pendingCfg, notifyKinds: { ...base.notifyKinds, ...(pendingCfg.notifyKinds ?? {}) } } : base;
  useEffect(() => setPendingCfg(null), [requests.config]);
  const saveCfg = (patch: Partial<FavoritesConfig>) => {
    setPendingCfg((p) => ({ ...(p ?? {}), ...patch, notifyKinds: { ...(p?.notifyKinds ?? {}), ...(patch.notifyKinds ?? {}) } as FavoritesConfig["notifyKinds"] }));
    void api.setFavoritesConfig(patch).catch((e) => (setPendingCfg(null), setMsg((e as Error).message)));
  };
  const [busy, setBusy] = useState(false);
  const act = (fn: () => Promise<unknown>, done?: (r: unknown) => string) => {
    setBusy(true);
    setMsg(null);
    fn()
      .then((r) => setMsg(done ? done(r) : null))
      .catch((e) => setMsg((e as Error).message))
      .finally(() => setBusy(false));
  };

  return (
    <div className="fav-page">
      <section className="fav-list" aria-label="즐겨찾기 에이전트">
        <div className="fav-head">
          <h1>즐겨찾기 에이전트</h1>
          <span className="muted small">{list.length}개</span>
        </div>
        {!list.length ? (
          <p className="muted small fav-empty">에이전트 창 오른쪽 위 ★를 누르면 여기에 모입니다.</p>
        ) : (
          <ul className="fav-rows">
            {list.map((a) => {
              const b = bucketOf(a);
              const t = turnTiming(a, now);
              const k = `${a.hostId}:${a.id}`;
              const expanded = open.has(k);
              return (
                <li key={k} {...rowProps(k)} className={`reorder-row ${expanded ? "expanded" : ""}`}>
                  <input type="checkbox" className="fav-pick" checked={picked.has(k)} onChange={() => setPicked(flip(picked, k))} aria-label={`${a.title ?? "에이전트"} 선택`} />
                  <button type="button" className="fav-expand" aria-expanded={expanded} aria-label={expanded ? "접기" : "펼치기: 마지막 답, 권한, 보내기"} title={expanded ? "접기" : "마지막 답 · 권한 · 보내기"} onClick={() => setOpen(flip(open, k))}>
                    {expanded ? "▾" : "▸"}
                  </button>
                  <a className={`fav-row b-${b}`} href={agentHref({ hostId: a.hostId, agentId: a.id }, undefined, "replace")}>
                    <ProviderLogo provider={a.provider} size={16} />
                    <span className="fav-title">{a.title || "(제목 없음)"}</span>
                    <span className={`pill ${quotaLabel(a) ? "error" : b}`} title={quotaLabel(a) ? a.quota?.message : undefined}>
                      <i className={`dot ${quotaLabel(a) ? "error" : b}`} />
                      {statusLabel(a)}
                    </span>
                    <span className="fav-preview muted">{a.preview?.text ?? ""}</span>
                    <span className="fav-host muted small">
                      {hostLabel.get(a.hostId)}
                      {(() => {
                        const r = (config.routes ?? []).find((x) => x.from === k);
                        return r ? <span className="fav-route-tag" title="끝나면 이 에이전트에게 알립니다"> → {nameOf(r.to)}</span> : null;
                      })()}
                    </span>
                    <span className="fav-time muted small" title={t?.title}>
                      {t ? t.text : formatAgo(lastActivity(a), now)}
                    </span>
                  </a>
                  <button
                    type="button"
                    className="pane-icon star on"
                    title="즐겨찾기에서 빼기"
                    aria-label={`${a.title ?? "에이전트"} 즐겨찾기에서 빼기`}
                    onClick={() => void api.setFavorite(a.hostId, a.id, false)}
                  >
                    <PaneIcon name="star" size={14} filled />
                  </button>
                  {expanded ? <FavDetail agent={a} route={<RouteEditor from={k} config={config} favorites={list} chats={saved.map((x) => byKey.get(x)).filter((x): x is Agent => !!x)} save={saveCfg} />} /> : null}
                </li>
              );
            })}
          </ul>
        )}
        {picked.size ? <BulkSend targets={list.filter((a) => picked.has(`${a.hostId}:${a.id}`))} onDone={() => setPicked(new Set())} /> : null}
        {requests.pending.length ? (
          <section className="fav-requests" aria-label="에이전트의 요청">
            <div className="fav-requests-head">
              <h2>에이전트가 허브에 한 요청</h2>
              {requests.pending.length > 1 ? (
                <>
                  <button type="button" className="button small primary" disabled={busy} onClick={() => act(() => api.decideAllControllerActions(true))}>
                    모두 실행
                  </button>
                  <button type="button" className="button small" disabled={busy} onClick={() => act(() => api.decideAllControllerActions(false))}>
                    모두 취소
                  </button>
                </>
              ) : null}
            </div>
            {requests.pending.map((r) => (
              <div key={r.id} className={`fav-request op-${r.op.op}`}>
                <span className="fav-request-text">
                  {saved.length > 1 && r.from ? <span className="hk-badge fav-request-from">{nameOf(r.from)}</span> : null}
                  {r.summary}
                </span>
                <button type="button" className="button small primary" disabled={busy} onClick={() => act(() => api.decideControllerAction(r.id, true))}>
                  실행
                </button>
                <button type="button" className="button small" disabled={busy} onClick={() => act(() => api.decideControllerAction(r.id, false))}>
                  취소
                </button>
              </div>
            ))}
          </section>
        ) : null}
        {requests.log.length ? (
          <details className="fav-log">
            <summary className="muted small">처리한 요청 {requests.log.length}개</summary>
            {requests.log
              .slice()
              .reverse()
              .map((l, k) => (
                <div key={k} className="muted small">
                  {formatAgo(l.at, now)} · {l.by === "rule" ? "[규칙] " : ""}
                  {l.summary} → {l.result}
                </div>
              ))}
          </details>
        ) : null}
        {controller ? (
          <div className="fav-tools">
            <button type="button" className="button small" disabled={busy} onClick={() => act(() => api.briefController(), () => "대화창의 에이전트에게 지금 목록을 보냈습니다.")}>
              현황 알려주기
            </button>
            {msg ? <span className="muted small">{msg}</span> : null}
          </div>
        ) : null}
        {list.length ? (
          <div className="fav-alerts">
            <label className="fav-switch">
              <input type="checkbox" role="switch" checked={config.notify} onChange={(e) => saveCfg({ notify: e.target.checked })} />
              <span>에이전트끼리 자동 알림</span>
            </label>
            <span className="muted small">{(config.routes ?? []).length ? `알림 ${config.routes.length}개 · 줄을 펼치거나 아래 알림 · 규칙에서 바꿉니다` : "줄을 펼쳐 \"끝나면 →\"에서 받을 에이전트를 고르세요"}</span>
          </div>
        ) : null}
        <ControllerSettings config={config} favorites={list} controllerKey={controller ? controllerKey : null} controllers={saved} chats={saved.map((x) => byKey.get(x)).filter((x): x is Agent => !!x)} nameOf={nameOf} />
      </section>
      <section className="fav-chat" aria-label="대화">
        {saved.length ? (
          <div className="fav-ctrl-tabs" role="tablist" aria-label="대화창">
            {saved.map((key) => {
              const a = byKey.get(key);
              const on = key === controllerKey && !changing;
              return (
                <span key={key} className={`fav-ctrl-tab ${on ? "on" : ""} ${a ? "" : "gone"}`}>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={on}
                    title={a ? `${a.title ?? ""} · ${hostLabel.get(a.hostId) ?? ""}` : "연결되지 않았거나 보관된 에이전트"}
                    onClick={() => {
                      setChanging(false);
                      if (key !== controllerKey) {
                        const i = key.indexOf(":");
                        void api.setController({ hostId: key.slice(0, i), agentId: key.slice(i + 1) });
                      }
                    }}
                  >
                    {a ? <ProviderLogo provider={a.provider} size={13} /> : null}
                    <span className="fav-ctrl-name">{a ? nameOf(key) : "(없음)"}</span>
                    {a ? <i className={`dot ${bucketOf(a)}`} aria-label={statusLabel(a)} /> : null}
                  </button>
                  <button type="button" className="fav-ctrl-x" title="대화창에서 빼기 (에이전트는 남습니다)" aria-label={`${nameOf(key)} 대화창에서 빼기`} onClick={() => void api.removeController(key)}>
                    ×
                  </button>
                </span>
              );
            })}
            <button type="button" className={`fav-ctrl-add ${changing ? "on" : ""}`} aria-pressed={changing} onClick={() => setChanging(!changing)}>
              + 대화창 추가
            </button>
          </div>
        ) : null}
        {controller && !changing ? (
          <AgentPage key={controllerKey!} hostId={controller.hostId} agentId={controller.id} variant="pane" closeHref={href({ page: "favorites" })} />
        ) : (
          <ControllerSetup agents={agents} favorites={boards.favorites ?? []} adding={saved.length > 0} exclude={saved} onDone={() => setChanging(false)} onCancel={saved.length ? () => setChanging(false) : undefined} />
        )}
      </section>
    </div>
  );
}

/** Make a controller, or pick an existing agent. With some saved already, this adds one more (and shows it). */
function ControllerSetup({
  agents,
  favorites,
  adding,
  exclude,
  onDone,
  onCancel,
}: {
  agents: Agent[];
  favorites: string[];
  adding: boolean;
  exclude: string[];
  onDone: () => void;
  onCancel?: () => void;
}) {
  const { hosts } = useLive();
  const online = hosts.filter((h) => h.status === "online");
  const [hostId, setHostId] = useState("");
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!hostId && online[0]) setHostId(online[0].id);
  }, [hostId, online]);
  useEffect(() => {
    if (!hostId) return;
    setProviders(null);
    api
      .providers(hostId)
      .then((list) => {
        setProviders(list);
        const first = list.find((p) => p.provider === "kiro") ?? list[0];
        setProvider(first?.provider ?? "");
      })
      .catch((e) => setError((e as Error).message));
  }, [hostId]);
  const current = providers?.find((p) => p.provider === provider);
  useEffect(() => {
    if (current) setModel((current.models.find((m) => m.isDefault) ?? current.models[0])?.id ?? "");
  }, [current]);
  // Chat agents are their own group: any agent that is not a favorite (and not open already).
  const choices = agents.filter((a) => !a.archivedAt && !a.parentAgentId && !favorites.includes(`${a.hostId}:${a.id}`) && !exclude.includes(`${a.hostId}:${a.id}`));
  return (
    <div className="fav-setup">
      <h2>대화창에 열 에이전트</h2>
      {adding ? (
        <p className="muted small">즐겨찾기와 따로, 즐겨찾기 에이전트들을 보고 시키는 에이전트를 모아 둡니다. 탭으로 번갈아 대화합니다.</p>
      ) : (
        <p className="muted small">즐겨찾기와 따로 둘 에이전트를 골라 여기서 대화합니다. 이 에이전트는 즐겨찾기 에이전트들의 상태를 보고, 시키면 대신 지시하고, "끝나면 →" 알림을 받을 수 있습니다.</p>
      )}
      <div className="fav-form">
        <label>
          있는 에이전트에서 고르기 (즐겨찾기 제외)
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">선택</option>
            {choices.map((a) => (
              <option key={`${a.hostId}:${a.id}`} value={`${a.hostId}:${a.id}`}>
                {a.title || "(제목 없음)"}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button"
          disabled={!pick}
          onClick={() => {
            const i = pick.indexOf(":");
            void api
              .setController({ hostId: pick.slice(0, i), agentId: pick.slice(i + 1) })
              .then(onDone)
              .catch((e) => setError((e as Error).message));
          }}
        >
          열기
        </button>
      </div>
      <div className="fav-form">
        <span className="muted small fav-form-or">또는 새로 만들기</span>
        <label>
          호스트
          <select value={hostId} onChange={(e) => setHostId(e.target.value)}>
            {online.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          제공자
          <select value={provider} onChange={(e) => setProvider(e.target.value)} disabled={!providers}>
            {(providers ?? []).map((p) => (
              <option key={p.provider} value={p.provider}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label>
          모델
          <select value={model} onChange={(e) => setModel(e.target.value)} disabled={!current}>
            {(current?.models ?? []).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="button primary"
          disabled={busy || !hostId || !provider || !model}
          onClick={() => {
            setBusy(true);
            setError(null);
            api
              .createController({ hostId, provider, model })
              .then(onDone)
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "만드는 중…" : "새로 만들어 열기"}
        </button>
      </div>
      {onCancel ? (
        <div className="fav-tools">
          <button type="button" className="button small" onClick={onCancel}>
            취소
          </button>
        </div>
      ) : null}
      {error ? <p className="error small">{error}</p> : null}
    </div>
  );
}
