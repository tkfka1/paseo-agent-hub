import { useEffect, useState } from "react";
import { api } from "../../api";
import { ProviderLogo } from "../../components/ProviderLogo";
import { href, openAgent } from "../../router";
import { agentKey, formatAgo, type Agent, type Host } from "../../types";
import { matches } from "./filter";

// ---- 보관 -------------------------------------------------------------------

export function Archived({ hosts, filterHost, search, notes, now }: { hosts: Host[]; filterHost: string | null; search: string; notes: Record<string, string>; now: number }) {
  const [state, setState] = useState<{ loading: boolean; agents: Agent[]; errors: string[] } | null>(null);
  const targets = hosts.filter((h) => h.status === "online" && (!filterHost || h.id === filterHost));
  const key = targets.map((h) => h.id).join(",");
  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, agents: [], errors: [] });
    void Promise.allSettled(targets.map((h) => api.archived(h.id))).then((results) => {
      if (cancelled) return;
      const agentsOut: Agent[] = [];
      const errors: string[] = [];
      results.forEach((r, i) => (r.status === "fulfilled" ? agentsOut.push(...r.value) : errors.push(`${targets[i].label}: ${r.reason}`)));
      agentsOut.sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""));
      setState({ loading: false, agents: agentsOut, errors });
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const hostById = new Map(hosts.map((h) => [h.id, h]));
  const list = (state?.agents ?? []).filter((a) => matches(a, search, notes));
  return (
    <div>
      {state?.loading ? <p className="muted">불러오는 중…</p> : null}
      {state?.errors.map((e) => (
        <p key={e} className="error">
          {e}
        </p>
      ))}
      {!state?.loading && list.length === 0 ? <p className="muted">없음</p> : null}
      <div className="card-grid">
        {list.map((agent) => (
          <a key={agentKey(agent)} className="agent-card archived" href={href({ page: "agent", hostId: agent.hostId, agentId: agent.id })}>
            <div className="agent-card-top">
              <span className="pill idle">보관됨</span>
              <span className="spacer" />
              <span className="muted small">{formatAgo(agent.archivedAt, now)}</span>
            </div>
            <div className="agent-card-title">{agent.title || "(제목 없음)"}</div>
            <div className="agent-card-meta muted small">
              <ProviderLogo provider={agent.provider} size={13} /> {agent.cwd}
              {hosts.length > 1 ? ` · ${hostById.get(agent.hostId)?.label ?? ""}` : ""}
            </div>
            <div className="agent-card-foot">
              <span className="spacer" />
              <button
                type="button"
                className="button small primary"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  void api.unarchive(agent.hostId, agent.id).then(() => {
                    setState((s) => (s ? { ...s, agents: s.agents.filter((x) => !(x.id === agent.id && x.hostId === agent.hostId)) } : s));
                    openAgent({ hostId: agent.hostId, agentId: agent.id });
                  });
                }}
              >
                다시 시작
              </button>
            </div>
          </a>
        ))}
      </div>
    </div>
  );
}
