import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { useLive } from "../live";
import { usePrefs } from "../hooks";
import { href, navigate } from "../router";
import type { ProviderInfo } from "../types";

export function NewAgent() {
  const { hosts, workspaces, boards } = useLive();
  const [groupId, setGroupId] = useState<string>(() => new URLSearchParams(location.hash.split("?")[1] ?? "").get("group") ?? "");
  const [memo, setMemo] = useState("");
  const [toggles, setToggles] = useState<Array<{ key: string; label: string; description: string | null }>>([]);
  const [optionValues, setOptionValues] = useState<Record<string, boolean>>({});
  const online = hosts.filter((h) => h.status === "online");
  const [hostId, setHostId] = useState<string>("");
  const [providers, setProviders] = useState<ProviderInfo[] | null>(null);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [modeId, setModeId] = useState("");
  const [thinking, setThinking] = useState("");
  const [target, setTarget] = useState<string>("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [prefs] = usePrefs();
  const defaults = prefs.newAgent;
  useEffect(() => {
    if (hostId || !online[0]) return;
    setHostId(online.find((h) => h.id === defaults.hostId)?.id ?? online[0].id);
  }, [hostId, online, defaults.hostId]);

  const [refreshing, setRefreshing] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    if (!hostId) return;
    setProviders(null);
    setError(null);
    (reload ? api.refreshProviders(hostId).then((r) => r.providers) : api.providers(hostId))
      .then((list) => {
        setProviders(list);
        const first = list.find((p) => p.provider === defaults.provider) ?? list[0];
        setProvider(first?.provider ?? "");
      })
      .catch((e) => setError((e as Error).message))
      .finally(() => setRefreshing(false));
  }, [hostId, reload]);

  const current = providers?.find((p) => p.provider === provider);
  useEffect(() => {
    if (!current) return;
    const mine = current.provider === defaults.provider;
    const preferred =
      (mine && current.models.find((m) => m.id === defaults.model)) || current.models.find((m) => m.isDefault) || current.models[0];
    setModel(preferred?.id ?? "");
    const mode = mine && current.modes.find((m) => m.id === defaults.modeId);
    setModeId(mode ? mode.id : (current.defaultModeId ?? current.modes[0]?.id ?? ""));
  }, [current]);
  const currentModel = current?.models.find((m) => m.id === model);
  useEffect(() => {
    setToggles([]);
    setOptionValues({});
    if (!hostId || !provider) return;
    let live = true;
    api
      .providerToggles(hostId, provider)
      .then((r) => live && setToggles(r.toggles))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [hostId, provider]);
  useEffect(() => setThinking(""), [model]);

  const hostWorkspaces = useMemo(() => workspaces.filter((w) => w.hostId === hostId), [workspaces, hostId]);
  useEffect(() => setTarget(hostWorkspaces[0]?.id ?? "__cwd"), [hostId, hostWorkspaces.length]);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await api.createAgent(hostId, {
        provider,
        model,
        ...(modeId ? { modeId } : {}),
        ...(thinking ? { thinkingOptionId: thinking } : {}),
        ...(target === "__cwd" ? { cwd } : { workspaceId: target }),
        prompt,
        ...(Object.values(optionValues).some(Boolean) ? { options: optionValues } : {}),
      });
      // Group and memo are hub-side; a failure here should not hide the agent that was created.
      await Promise.allSettled([
        groupId ? api.assign({ kind: "agent", hostId: created.hostId, id: created.agentId }, groupId) : null,
        memo.trim() ? api.setNote(created.hostId, created.agentId, memo) : null,
      ]);
      navigate({ page: "agent", hostId: created.hostId, agentId: created.agentId });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const ready = hostId && provider && model && prompt.trim() && (target !== "__cwd" || cwd.trim().startsWith("/"));

  return (
    <div className="page narrow">
      <div className="page-header">
        <div>
          <a href={href({ page: "dashboard" })}>← 목록</a>
          <h1 className="hk-visually-hidden">새 에이전트</h1>
        </div>
      </div>
      {online.length === 0 ? <p className="muted">호스트 없음</p> : null}
      <form
        className="panel"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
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
          위치
          <select value={target} onChange={(e) => setTarget(e.target.value)}>
            {hostWorkspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.title ?? w.name} — {w.directory}
              </option>
            ))}
            <option value="__cwd">새 폴더 경로 직접 입력…</option>
          </select>
        </label>
        {target === "__cwd" ? (
          <label>
            경로 (절대 경로)
            <input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="/home/me/project" />
          </label>
        ) : null}
        <div className="grid2">
          <label>
            <span className="label-row">
              프로바이더
              <button
                type="button"
                className="link-btn small"
                disabled={refreshing || !hostId}
                title="이 호스트의 프로바이더를 다시 찾고 모델 목록을 새로 받습니다"
                onClick={(e) => {
                  e.preventDefault();
                  setRefreshing(true);
                  setReload((n) => n + 1);
                }}
              >
                {refreshing ? "새로고침 중…" : "새로고침"}
              </button>
            </span>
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
          <label>
            모드
            <select value={modeId} onChange={(e) => setModeId(e.target.value)} disabled={!current?.modes.length}>
              {(current?.modes ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <label>
            생각 수준
            <select value={thinking} onChange={(e) => setThinking(e.target.value)} disabled={!currentModel?.thinkingOptions.length}>
              <option value="">기본</option>
              {(currentModel?.thinkingOptions ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div className="grid2">
          <label>
            그룹
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">미분류</option>
              {boards.groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            메모
            <input value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={4000} placeholder="선택" />
          </label>
        </div>
        {toggles.length ? (
          <div className="new-agent-toggles">
            {toggles.map((t) => (
              <label key={t.key} className="check" title={t.description ?? undefined}>
                <input type="checkbox" checked={!!optionValues[t.key]} onChange={(e) => setOptionValues({ ...optionValues, [t.key]: e.target.checked })} />
                {t.key === "auto_accept" ? "자동 허용 (도구 사용을 묻지 않고 허용)" : t.label}
              </label>
            ))}
          </div>
        ) : null}
        <label>
          첫 메시지
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={6} placeholder="무엇을 할까요?" />
        </label>
        <div className="actions">
          <button className="button primary" disabled={!ready || busy}>
            {busy ? "만드는 중…" : "만들기"}
          </button>
          {error ? <span className="error">{error}</span> : null}
        </div>
      </form>
    </div>
  );
}
