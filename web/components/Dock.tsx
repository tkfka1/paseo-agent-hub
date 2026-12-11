import { useMemo, useState } from "react";
import { useNow, useStored } from "../hooks";
import { useLive } from "../live";
import { isOpen, openAgent, opensInTab, useRoute, toggleHref } from "../router";
import { bucketOf, lastActivity, quotaLabel, turnTiming, type Agent } from "../types";
import { ProviderLogo } from "./ProviderLogo";
import { prefetchTimeline } from "../timelineCache";
import { api } from "../api";
import { useFloating } from "../floating";

/** Bottom-right: agents that need attention, then the ones running. Click to open. */
export function Dock() {
  const { agents, hosts } = useLive();
  const [state, setState] = useStored("dock", { collapsed: matchMedia("(max-width: 899.98px)").matches });
  const route = useRoute();
  const now = useNow(30_000);
  const float = useFloating("dock");
  const label = useMemo(() => new Map(hosts.map((h) => [h.id, h.label])), [hosts]);
  const top = agents.filter((a) => !a.parentAgentId && !a.archivedAt);
  const byRecent = (x: Agent, y: Agent) => lastActivity(y).localeCompare(lastActivity(x));
  // Errors get their own section: a failed turn, or Paseo flagging the agent for an error.
  const isError = (a: Agent) => {
    const b = bucketOf(a);
    return b === "error" || (b !== "running" && !!quotaLabel(a)) || (b === "attention" && !a.pendingPermissions.length && a.attentionReason === "error");
  };
  const errors = top.filter(isError).sort(byRecent);
  const attention = top.filter((a) => bucketOf(a) === "attention" && !isError(a)).sort(byRecent);
  const running = top.filter((a) => bucketOf(a) === "running").sort(byRecent);
  if (route.page === "agent" || (!attention.length && !running.length && !errors.length)) return null;
  const row = (a: Agent) => {
    const ref = { hostId: a.hostId, agentId: a.id };
    // What Paseo says the agent is waiting for, in words.
    const [why, tone] =
      quotaLabel(a) && bucketOf(a) !== "running"
        ? [a.needsLogin ? "로그인 필요" : "한도 소진", "error"]
        : isError(a)
        ? ["오류", "error"]
        : bucketOf(a) === "running"
        ? [a.status === "running" || a.status === "initializing" ? "실행 중" : `백그라운드 ${a.backgroundRunning ?? ""}`.trim(), "running"]
        : a.pendingPermissions.length || a.attentionReason === "permission"
          ? [a.pendingPermissions[0]?.kind === "question" ? "질문" : "권한 요청", "attention"]
          : a.attentionReason === "error"
            ? ["오류", "error"]
            : a.attentionReason === "finished"
              ? ["작업 끝남", "attention"]
              : ["확인 필요", "attention"];
    return (
      <a
        key={`${a.hostId}:${a.id}`}
        onMouseEnter={() => prefetchTimeline(a.hostId, a.id)}
        className={`dock-row ${isOpen(ref) ? "open" : ""}`}
        href={toggleHref(ref)}
        onClick={(e) => opensInTab() && (e.preventDefault(), openAgent(ref))}
        title={`${a.title ?? ""} · ${label.get(a.hostId) ?? ""}${quotaLabel(a) ? `\n${quotaLabel(a)}: ${a.quota?.message ?? ""}` : isError(a) && a.lastError ? `\n${a.lastError}` : ""}`}
      >
        <ProviderLogo provider={a.provider} size={14} />
        <span className="dock-title">{a.title || "(제목 없음)"}</span>
        {(() => {
          const t = turnTiming(a, now);
          return t ? (
            <span className="dock-time" title={t.title}>
              {t.text}
            </span>
          ) : null;
        })()}
        <span className={`dock-why ${tone}`}>{why}</span>
        {isError(a) && !quotaLabel(a) ? <RetryButton hostId={a.hostId} agentId={a.id} /> : null}
      </a>
    );
  };
  return (
    <aside
      ref={float.ref}
      className={`dock ${state.collapsed ? "collapsed" : ""} ${float.floating ? "floating" : ""}`}
      style={state.collapsed ? { ...float.style, height: undefined } : float.style}
      aria-label="확인 필요·오류·실행 중"
    >
      <button
        type="button"
        className="dock-head"
        {...float.headProps}
        onClick={() => setState({ collapsed: !state.collapsed })}
        aria-expanded={!state.collapsed}
      >
        <span className="hk-visually-hidden" role="status">{`확인 필요 ${attention.length}, 오류 ${errors.length}, 실행 중 ${running.length}`}</span>
        {attention.length ? (
          <span className="dock-count attention">
            <i className="dot attention" />
            확인 {attention.length}
          </span>
        ) : null}
        {errors.length ? (
          <span className="dock-count error">
            <i className="dot error" />
            오류 {errors.length}
          </span>
        ) : null}
        {running.length ? (
          <span className="dock-count running">
            <i className="dot running" />
            실행 {running.length}
          </span>
        ) : null}
        <span className="dock-caret">{state.collapsed ? "▴" : "▾"}</span>
      </button>
      {state.collapsed ? null : (
        <div className="dock-list">
          {attention.length ? <div className="dock-section">{attention.map(row)}</div> : null}
          {errors.length ? <div className="dock-section errors">{errors.map(row)}</div> : null}
          {running.length ? <div className="dock-section running">{running.map(row)}</div> : null}
        </div>
      )}
      {state.collapsed ? null : float.grip}
    </aside>
  );
}

/** 다시 보내기 on an error row: sends the agent's last message again. */
function RetryButton({ hostId, agentId }: { hostId: string; agentId: string }) {
  const [state, setState] = useState<"idle" | "busy" | "done" | "fail">("idle");
  return (
    <button
      type="button"
      className={`dock-retry ${state}`}
      title={state === "fail" ? "다시 보내지 못했습니다" : "마지막 메시지 다시 보내기"}
      aria-label="마지막 메시지 다시 보내기"
      disabled={state === "busy" || state === "done"}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setState("busy");
        api.retry(hostId, agentId).then(() => setState("done"), () => setState("fail"));
      }}
    >
      {state === "done" ? "✓" : "↻"}
    </button>
  );
}
