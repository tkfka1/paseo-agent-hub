import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { setPendingSwitch, usePendingSwitch } from "../../providerSwitch";
import { api, providersRefreshed } from "../../api";
import { InlineCode } from "../../components/Copy";
import { useDismiss, useMenu, useMenuKeys } from "../../a11y";
import { type Agent, type ProviderInfo } from "../../types";
import { providersChanged, useLive } from "../../live";
import { older } from "../../modelHints";
import { PaneIcon } from "../../components/PaneIcon";
import { modelMismatch } from "../../../shared/modelMismatch";

/** "⋯" menu: mode, stop the running turn, reload, archive. */
export function AgentMenu({
  hostId,
  agentId,
  agent,
  onArchived,
}: {
  hostId: string;
  agentId: string;
  agent: Agent;
  onArchived: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenu(open, () => setOpen(false), { inside: [ref], menu: list, trigger: btn });
  return (
    <div className="agent-menu" ref={ref}>
      <button ref={btn} type="button" className="pane-icon" aria-label="더 보기" title="더 보기" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <MoreIcon />
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list" role="menu" aria-label="더 보기">
          <AgentMenuItems hostId={hostId} agentId={agentId} agent={agent} onArchived={onArchived} onDone={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}

export function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.8" />
      <circle cx="12" cy="12" r="1.8" />
      <circle cx="19" cy="12" r="1.8" />
    </svg>
  );
}

/** What 더 보기 holds: options, stop, reload, archive, and facts about the agent (also in the phone's side sheet). */
export function AgentMenuItems({ hostId, agentId, agent, onArchived, onDone }: { hostId: string; agentId: string; agent: Agent; onArchived: () => void; onDone: () => void }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, closeAfter = true) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (closeAfter) onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.stats>> | null>(null);
  useEffect(() => {
    api.stats(hostId, agentId).then(setStats).catch(() => setStats(null));
  }, [hostId, agentId]);
  const when = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
  const running = agent.status === "running" || agent.status === "initializing";
  return (
    <>
      {(agent.toggles ?? []).filter((t) => t.key !== "auto_accept").length ? (
        <>
          <div className="agent-menu-label">옵션</div>
          {(agent.toggles ?? [])
            .filter((t) => t.key !== "auto_accept")
            .map((t) => (
              <button
                key={t.key}
                type="button"
                role="menuitemcheckbox"
                aria-checked={t.on}
                disabled={busy}
                title={t.description ?? undefined}
                onClick={() => void run(() => api.setOptions(hostId, agentId, { [t.key]: !t.on }), false)}
              >
                <span className="check">{t.on ? "✓" : ""}</span>
                {t.label}
              </button>
            ))}
          <div className="agent-menu-sep" />
        </>
      ) : null}
      {running ? (
        <button type="button" role="menuitem" disabled={busy} onClick={() => void run(() => api.stop(hostId, agentId))}>
          <span className="check" />
          작업 멈추기
        </button>
      ) : null}
      {!agent.archivedAt ? (
        <button
          type="button"
          role="menuitem"
          disabled={busy}
          title="제공자 세션을 지금 설정으로 다시 엽니다. 대화는 그대로이고, 작업 중이면 멈춥니다."
          onClick={() => void run(() => api.reload(hostId, agentId))}
        >
          <span className="check" />
          다시 로드
        </button>
      ) : null}
      {!agent.archivedAt ? (
        confirm ? (
          <div className="agent-menu-confirm">
            <span>보관할까요?</span>
            <button type="button" className="danger" disabled={busy} onClick={() => void run(() => api.archive(hostId, agentId).then(onArchived))}>
              보관
            </button>
            <button type="button" onClick={() => setConfirm(false)}>
              취소
            </button>
          </div>
        ) : (
          <button type="button" role="menuitem" className="danger" onClick={() => setConfirm(true)}>
            <span className="check" />
            보관하기
          </button>
        )
      ) : null}
      {error ? <div className="error small agent-menu-error">{error}</div> : null}
      <div className="agent-menu-sep" />
      <dl className="agent-info">
        <dt>에이전트 ID</dt>
        <dd className="mono agent-id">
          <InlineCode text={agent.id} />
        </dd>
        <dt>만든 때</dt>
        <dd>{when(agent.createdAt)}</dd>
        <dt>마지막 메시지</dt>
        <dd>{when(agent.lastUserMessageAt ?? agent.updatedAt)}</dd>
        {stats ? (
          <>
            <dt>대화</dt>
            <dd>
              보냄 {stats.messages}{stats.partial ? "+" : ""} · 답 {stats.replies} · 도구 {stats.tools}
            </dd>
          </>
        ) : null}
        <dt>경로</dt>
        <dd className="mono" title={agent.cwd}>
          {agent.cwd}
        </dd>
        {agent.lastError ? (
          <>
            <dt>마지막 오류</dt>
            <dd className="error" title={agent.lastError}>
              {agent.lastError}
            </dd>
          </>
        ) : null}
      </dl>
    </>
  );
}

/** Modes for an agent: its own list when loaded, otherwise the provider's (fetched on demand). */
function useModes(hostId: string, agent: Agent, enabled: boolean) {
  const own = (agent.availableModes ?? []).filter((m) => m && m.id);
  const [fetched, setFetched] = useState<Array<{ id: string; label?: string; name?: string }>>([]);
  useEffect(() => {
    if (!enabled || own.length || fetched.length) return;
    api
      .providerModes(hostId, agent.provider, agent.cwd)
      .then((r) => setFetched(r.modes.filter((m) => m && m.id)))
      .catch(() => {});
  }, [enabled, own.length, fetched.length, hostId, agent.provider, agent.cwd]);
  return own.length ? own : fetched;
}

/** Current permission mode as a small chip; click to switch. */
export function ModeChip({ hostId, agent }: { hostId: string; agent: Agent }) {
  const [open, setOpen] = useState(false);
  const modes = useModes(hostId, agent, true);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenu(open, () => setOpen(false), { inside: [ref], menu: list, trigger: btn });
  const current = modes.find((m) => m.id === agent.currentModeId);
  if (!modes.length && !agent.currentModeId) return null;
  const label = current?.label ?? current?.name ?? agent.currentModeId ?? "모드";
  const risky = /bypass|yolo|full|danger|auto/i.test(agent.currentModeId ?? "");
  return (
    <div className="agent-menu mode-chip-wrap" ref={ref}>
      <button ref={btn} type="button" className={`mode-chip ${risky ? "risky" : ""}`} title="권한 모드" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label} ▾
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list" role="menu" aria-label="권한 모드">
          <ModeItems hostId={hostId} agent={agent} onDone={() => setOpen(false)} />
        </div>
      ) : null}
    </div>
  );
}

/** The permission modes to pick from (the chip's menu, and the phone's side sheet). */
export function ModeItems({ hostId, agent, onDone }: { hostId: string; agent: Agent; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modes = useModes(hostId, agent, true);
  if (!modes.length) return null;
  return (
    <>
      <div className="agent-menu-label">권한 모드</div>
      {modes.map((m) => (
        <button
          key={m.id}
          type="button"
          role="menuitemradio"
          aria-checked={agent.currentModeId === m.id}
          className={agent.currentModeId === m.id ? "active" : ""}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            api
              .setMode(hostId, agent.id, m.id)
              .then(onDone)
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          <span className="check">{agent.currentModeId === m.id ? "✓" : ""}</span>
          {m.label ?? m.name ?? m.id}
        </button>
      ))}
      {error ? <div className="error small agent-menu-error">{error}</div> : null}
    </>
  );
}

/** Paseo's "Auto Accept" for ACP providers (Kiro, OpenCode, Copilot…): approve tool prompts without asking. */
export function AutoAcceptChip({ agent }: { agent: Agent }) {
  const toggle = agent.toggles?.find((t) => t.key === "auto_accept");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!toggle) return null;
  return (
    <button
      type="button"
      className={`mode-chip auto-accept ${toggle.on ? "risky on" : ""}`}
      aria-pressed={toggle.on}
      aria-label={toggle.on ? "자동 허용 켜짐" : "자동 허용"}
      disabled={busy}
      title={error ?? (toggle.on ? "도구 사용을 묻지 않고 모두 허용 중 · 눌러서 끄기" : "도구 사용 요청을 자동으로 허용하기")}
      onClick={() => {
        setBusy(true);
        setError(null);
        api
          .setOptions(agent.hostId, agent.id, { auto_accept: !toggle.on })
          .catch((e) => setError((e as Error).message))
          .finally(() => setBusy(false));
      }}
    >
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3 5 6v5c0 4.5 3 8.3 7 9.5 4-1.2 7-5 7-9.5V6z" />
        {toggle.on ? <path d="m9 12 2 2 4-4" /> : null}
      </svg>
      <span className="auto-accept-text">자동 허용{toggle.on ? " 켜짐" : ""}</span>
    </button>
  );
}

/** Provider catalogs per host, fetched once per page load. */
const catalogs = new Map<string, Promise<ProviderInfo[]>>();
providersRefreshed.add((hostId, list) => catalogs.set(hostId, Promise.resolve(list)));
providersChanged.add((hostId) => catalogs.delete(hostId));

const catalogOf = (hostId: string) => {
  let hit = catalogs.get(hostId);
  if (!hit) {
    hit = api.providers(hostId).catch((e) => (catalogs.delete(hostId), Promise.reject(e)));
    catalogs.set(hostId, hit);
  }
  return hit;
};

/** ★ in the header: adds the agent to (or removes it from) the favorites next to the dock. */
export function StarButton({ hostId, agentId, on }: { hostId: string; agentId: string; on: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={`pane-icon star ${on ? "on" : ""}`}
      title={on ? "즐겨찾기에서 빼기" : "즐겨찾기"}
      aria-label="즐겨찾기"
      aria-pressed={on}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        api
          .setFavorite(hostId, agentId, !on)
          .catch(() => {})
          .finally(() => setBusy(false));
      }}
    >
      <PaneIcon name="star" filled={on} />
    </button>
  );
}

/** The model name in the header: click to switch model or thinking level. */
export function ModelPicker({ agent }: { agent: Agent }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<ProviderInfo | null>(null);
  // The other AI tools this host has, to move the chat to one of them.
  const [others, setOthers] = useState<ProviderInfo[]>([]);
  const pendingSwitch = usePendingSwitch(agent.hostId, agent.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const r = ref.current?.getBoundingClientRect();
    setPos(r && !matchMedia("(max-width: 640px)").matches ? { top: r.bottom + 4, left: Math.min(r.left, window.innerWidth - 240) } : null);
    catalogOf(agent.hostId)
      .then((list) => {
        const mine = list.find((p) => p.provider === agent.provider);
        setInfo(mine ?? null);
        setOthers(list.filter((p) => p.provider !== agent.provider && p.models.length));
        // The host has no model list for it (its program failed to start): say so instead of loading forever.
        setError(mine ? null : `호스트가 ${agent.provider}의 모델 목록을 못 불러왔습니다. AI 도구에서 업데이트하거나 호스트 화면에서 프로바이더 새로고침을 해 보세요.`);
      })
      .catch((e) => setError((e as Error).message));
  }, [open, agent.hostId, agent.provider]);
  // Models other hosts list for this tool and this host does not: the menu says so, and where to update.
  const { hosts: allHosts } = useLive();
  const [lacking, setLacking] = useState<string[]>([]);
  useEffect(() => {
    if (!open || !info) return;
    let live = true;
    const others = allHosts.filter((h) => h.id !== agent.hostId && h.status === "online");
    void Promise.all(others.map((h) => catalogOf(h.id).catch(() => [] as ProviderInfo[]))).then((lists) => {
      if (!live) return;
      const own = new Set(info.models.map((m) => m.id));
      const seen = new Map<string, string>();
      lists.forEach((list, i) => {
        // Only a host with a newer Paseo than this one explains a missing model by an update.
        const newer = older(allHosts.find((h) => h.id === agent.hostId)?.version, others[i]?.version);
        if (newer) for (const m of list.find((p) => p.provider === agent.provider)?.models ?? []) if (!own.has(m.id) && !seen.has(m.id)) seen.set(m.id, m.label);
      });
      setLacking([...seen.values()].slice(0, 3));
    });
    return () => {
      live = false;
    };
  }, [open, info, allHosts, agent.hostId, agent.provider]);
  // Warm the catalog as soon as the header shows, so the menu opens with the list ready.
  useEffect(() => {
    void catalogOf(agent.hostId).catch(() => {});
  }, [agent.hostId]);
  const current = info?.models.find((m) => m.id === agent.model);
  const mismatch = modelMismatch(agent.model, agent.runtimeModel);
  const btn = useRef<HTMLButtonElement>(null);
  useDismiss(open, [ref, menuRef], () => setOpen(false));
  useMenuKeys(open && !!info, menuRef, btn, () => setOpen(false));
  const apply = (body: { modelId?: string; thinkingOptionId?: string | null }) => {
    setBusy(true);
    setError(null);
    api
      .setModel(agent.hostId, agent.id, body)
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
  };
  return (
    <span className="agent-menu model-picker" ref={ref}>
      <button ref={btn} type="button" className="model-btn" title={mismatch ? `설정은 ${agent.model}인데 에이전트 세션은 ${agent.runtimeModel}(으)로 돌고 있습니다. 더 보기(⋯) → 다시 로드 후 다시 골라 보세요.` : "모델 바꾸기"} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {current?.label ?? agent.model ?? agent.provider} ▾{mismatch ? <span className="model-warn" aria-hidden="true"> ⚠</span> : null}
      </button>
      {open ? createPortal(
        <div
          ref={menuRef}
          className="agent-menu-list model-list"
          role="menu"
          style={pos ? { position: "fixed", top: pos.top, left: pos.left, right: "auto", maxHeight: `calc(100vh - ${pos.top + 12}px)` } : undefined}
        >
          {others.length ? (
            // At the top: a tool's model list can be long.
            <div className="switch-ai">
              <div className="agent-menu-label">다른 AI로 바꾸기</div>
              <div className="switch-ai-list">
                {others.map((p) => {
                  const model = p.models.find((m) => m.isDefault) ?? p.models[0];
                  const on = pendingSwitch?.provider === p.provider;
                  return (
                    <button
                      key={p.provider}
                      type="button"
                      role="menuitemradio"
                      aria-checked={on}
                      className={`chip${on ? " on" : ""}`}
                      title={`다음 메시지를 ${p.label}(${model?.label ?? model?.id ?? "기본 모델"})로 보냅니다. 지금까지의 대화가 넘어갑니다.`}
                      onClick={() => {
                        setPendingSwitch(agent.hostId, agent.id, on ? null : { provider: p.provider, model: model?.id, label: `${p.label}${model ? ` · ${model.label ?? model.id}` : ""}` });
                        setOpen(false);
                      }}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
              <div className="agent-menu-sep" />
            </div>
          ) : null}
          <div className="agent-menu-label">모델</div>
          {mismatch ? (
            <div className="agent-menu-error small" role="alert">
              설정은 {agent.model}인데 세션은 {agent.runtimeModel}(으)로 돌고 있습니다. 더 보기(⋯) → 다시 로드 후 다시 골라 보세요.
            </div>
          ) : null}
          {!info && !error ? <div className="muted small agent-menu-error">불러오는 중…</div> : null}
          {info && agent.model && !current ? (
            // The host no longer lists the model this agent runs on (e.g. a removed local model).
            <button type="button" role="menuitemradio" aria-checked className="active" disabled title="이 호스트의 모델 목록에 더 이상 없습니다">
              <span className="check">✓</span>
              {agent.model} <span className="muted small">(현재 · 목록에 없음)</span>
            </button>
          ) : null}
          {info?.models.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === agent.model}
              className={m.id === agent.model ? "active" : ""}
              disabled={busy}
              onClick={() => m.id !== agent.model && apply({ modelId: m.id })}
            >
              <span className="check">{m.id === agent.model ? "✓" : ""}</span>
              {m.label ?? m.id}
            </button>
          ))}
          {current?.thinkingOptions?.length ? (
            <>
              <div className="agent-menu-sep" />
              <div className="agent-menu-label">생각 수준</div>
              {[{ id: "", label: "기본" }, ...current.thinkingOptions].map((t) => {
                const on = (agent.thinkingOptionId ?? "") === t.id;
                return (
                  <button
                    key={t.id || "default"}
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    className={on ? "active" : ""}
                    disabled={busy}
                    onClick={() => !on && apply({ thinkingOptionId: t.id || null })}
                  >
                    <span className="check">{on ? "✓" : ""}</span>
                    {t.label}
                  </button>
                );
              })}
            </>
          ) : null}
          {lacking.length ? (
            <div className="muted small agent-menu-error model-lacking">
              이 호스트에는 없는 모델: {lacking.join(", ")}. <a href="#/tools">AI 도구에서 이 호스트의 Paseo와 {info?.label ?? agent.provider}를 올려 보세요</a>
            </div>
          ) : null}
          {agent.status === "running" ? <div className="muted small agent-menu-error">작업 중이면 다음 메시지부터 적용됩니다.</div> : null}
          {error ? <div className="error small agent-menu-error">{error}</div> : null}
        </div>,
        document.body,
      ) : null}
    </span>
  );
}
