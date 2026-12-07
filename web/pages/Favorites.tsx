import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { useLive } from "../live";
import { agentHref, href } from "../router";
import { bucketOf, formatAgo, lastActivity, statusLabel, turnTiming, type Agent, type ProviderInfo } from "../types";
import { AgentPage } from "./AgentPage";

/**
 * Favorite agents: one line each in the middle, and on the right the chat with the controller agent
 * that looks after them.
 */
export function FavoritesPage() {
  const { agents, hosts, boards } = useLive();
  const now = useNow(30_000);
  const byKey = useMemo(() => new Map(agents.map((a) => [`${a.hostId}:${a.id}`, a])), [agents]);
  const hostLabel = useMemo(() => new Map(hosts.map((h) => [h.id, h.label])), [hosts]);
  const list = (boards.favorites ?? []).map((k) => byKey.get(k)).filter((a): a is Agent => !!a && !a.archivedAt);
  const controllerKey = boards.controller ?? null;
  const controller = controllerKey ? byKey.get(controllerKey) : undefined;
  const [msg, setMsg] = useState<string | null>(null);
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
              return (
                <li key={`${a.hostId}:${a.id}`}>
                  <a className={`fav-row b-${b}`} href={agentHref({ hostId: a.hostId, agentId: a.id }, undefined, "replace")}>
                    <ProviderLogo provider={a.provider} size={16} />
                    <span className="fav-title">{a.title || "(제목 없음)"}</span>
                    <span className={`pill ${b}`}>
                      <i className={`dot ${b}`} />
                      {statusLabel(a)}
                    </span>
                    <span className="fav-preview muted">{a.preview?.text ?? ""}</span>
                    <span className="fav-host muted small">{hostLabel.get(a.hostId)}</span>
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
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true">
                      <path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z" />
                    </svg>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {controller ? (
          <div className="fav-tools">
            <button type="button" className="button small" disabled={busy} onClick={() => act(() => api.briefController(), () => "관제 에이전트에게 지금 목록을 보냈습니다.")}>
              현황 알려주기
            </button>
            <button
              type="button"
              className="button small"
              disabled={busy}
              title="관제 에이전트가 있는 호스트의 Paseo에 다른 호스트들을 연결합니다. 그 호스트의 에이전트가 다른 호스트의 에이전트를 다룰 수 있게 됩니다."
              onClick={() =>
                confirm("관제 에이전트가 있는 호스트의 Paseo에 다른 호스트들을 연결할까요?\n그 호스트의 에이전트들이 다른 호스트의 에이전트를 보고 지시할 수 있게 됩니다.") &&
                act(
                  () => api.linkControllerHosts(),
                  (r) =>
                    ((r as { results: Array<{ label: string; status: string; error?: string }> }).results ?? [])
                      .map((x) => `${x.label}: ${x.status}${x.error ? ` (${x.error})` : ""}`)
                      .join(" · ") || "연결할 다른 호스트가 없습니다.",
                )
              }
            >
              다른 호스트 연결
            </button>
            <button type="button" className="link-btn small" disabled={busy} onClick={() => act(() => api.setController(null))}>
              관제 에이전트 바꾸기
            </button>
            {msg ? <span className="muted small">{msg}</span> : null}
          </div>
        ) : null}
      </section>
      <section className="fav-chat" aria-label="관제 에이전트">
        {controller ? (
          <AgentPage key={controllerKey!} hostId={controller.hostId} agentId={controller.id} variant="pane" closeHref={href({ page: "favorites" })} />
        ) : (
          <ControllerSetup agents={agents} />
        )}
      </section>
    </div>
  );
}

/** No controller yet: make one, or pick an existing agent. */
function ControllerSetup({ agents }: { agents: Agent[] }) {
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
  const choices = agents.filter((a) => !a.archivedAt && !a.parentAgentId);
  return (
    <div className="fav-setup">
      <h2>관제 에이전트</h2>
      <p className="muted small">즐겨찾기한 에이전트들의 상태를 보고, 시키면 대신 지시하는 에이전트입니다. 여기서 대화합니다.</p>
      <div className="fav-form">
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
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "만드는 중…" : "관제 에이전트 만들기"}
        </button>
      </div>
      <div className="fav-form">
        <label>
          또는 있는 에이전트로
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
            void api.setController({ hostId: pick.slice(0, i), agentId: pick.slice(i + 1) }).catch((e) => setError((e as Error).message));
          }}
        >
          지정
        </button>
      </div>
      {error ? <p className="error small">{error}</p> : null}
    </div>
  );
}
