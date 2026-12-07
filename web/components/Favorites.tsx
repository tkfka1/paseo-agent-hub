import { useMemo } from "react";
import { useNow, useStored } from "../hooks";
import { useLive } from "../live";
import { agentHref, isOpen, openAgent, opensInTab } from "../router";
import { BUCKET_LABEL, bucketOf, turnTiming, type Agent } from "../types";
import { ProviderLogo } from "./ProviderLogo";
import { api } from "../api";
import { useReorder } from "../reorder";

/** Starred agents, between the memo and the dock. Shown once something is starred. Click to open. */
export function Favorites() {
  const { agents, boards } = useLive();
  const [state, setState] = useStored("favorites", { collapsed: false });
  const now = useNow(30_000);
  const byKey = useMemo(() => new Map(agents.map((a) => [`${a.hostId}:${a.id}`, a])), [agents]);
  const list = (boards.favorites ?? []).map((k) => byKey.get(k)).filter((a): a is Agent => !!a && !a.archivedAt);
  const { rowProps } = useReorder(boards.favorites ?? [], (next) => void api.orderFavorites(next), "dock-favorites");
  if (!list.length) return null;
  return (
    <aside className={`dock favorites ${state.collapsed ? "collapsed" : ""}`} aria-label="즐겨찾기">
      <button type="button" className="dock-head" onClick={() => setState({ collapsed: !state.collapsed })} aria-expanded={!state.collapsed}>
        <span className="dock-count fav">★ 즐겨찾기 {list.length}</span>
        <span className="dock-caret">{state.collapsed ? "▴" : "▾"}</span>
      </button>
      {state.collapsed ? null : (
        <div className="dock-list">
          <div className="dock-section">
            {list.map((a) => {
              const ref = { hostId: a.hostId, agentId: a.id };
              const b = bucketOf(a);
              const t = turnTiming(a, now);
              return (
                <a
                  key={`${a.hostId}:${a.id}`}
                  {...rowProps(`${a.hostId}:${a.id}`)}
                  className={`dock-row reorder-row ${isOpen(ref) ? "open" : ""}`}
                  href={agentHref(ref, undefined, "replace")}
                  onClick={(e) => opensInTab() && (e.preventDefault(), openAgent(ref))}
                  title={a.title ?? ""}
                >
                  <ProviderLogo provider={a.provider} size={14} />
                  <span className="dock-title">{a.title || "(제목 없음)"}</span>
                  {t?.running ? <span className="dock-time">{t.text}</span> : null}
                  <i className={`dot ${b}`} title={BUCKET_LABEL[b]} aria-label={BUCKET_LABEL[b]} />
                </a>
              );
            })}
          </div>
        </div>
      )}
    </aside>
  );
}
