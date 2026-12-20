import { useMemo } from "react";
import { CARD_SORTS, type CardSort } from "../order";
import { usePrefs, type CardSize } from "../hooks";

const CARD_SIZES: Array<[CardSize, string]> = [
  ["large", "크게"],
  ["medium", "중간"],
  ["small", "작게"],
];
import { selection, useSelection } from "../selection";
import { nest, workspaceLabel } from "../boards";
import { useNow, useStored } from "../hooks";
import { useRemembered } from "../uiMemory";
import { useLive } from "../live";
import { href, type View } from "../router";
import { BUCKETS, BUCKET_LABEL, agentKey, bucketOf, type Bucket } from "../types";
import { byPriority, nodeMatches } from "./dashboard/filter";
import { GroupsView, NewGroupCard } from "./dashboard/groups";
import { WorkspacesView } from "./dashboard/workspaces";
import { Archived } from "./dashboard/archived";
import { BulkBar } from "./dashboard/bulk";

interface Filters {
  status: Bucket | "all";
  host: string | null;
  provider: string | null;
  /** `${hostId}:${workspaceId}` */
  workspace: string | null;
}

const DEFAULT_FILTERS: Filters = { status: "all", host: null, provider: null, workspace: null };

export function Dashboard({ view }: { view: View }) {
  // What was typed and opened is still there when you come back from a chat.
  const [filtersOpen, setFiltersOpen] = useRemembered("dash:filters-open", false);
  const [prefs, setPrefs] = usePrefs();
  const { hosts, agents, workspaces, boards, connected } = useLive();
  const sel = useSelection();
  const now = useNow();
  const [filters, setFilters] = useStored("dashboard2", DEFAULT_FILTERS);
  const activeFilters = [filters.host, filters.workspace, filters.provider].filter(Boolean).length + (prefs.cardSort && prefs.cardSort !== "manual" ? 1 : 0);
  const [search, setSearch] = useRemembered("dash:search", "");
  const [showArchived, setShowArchived] = useRemembered("dash:archived", false);
  const [showHidden, setShowHidden] = useStored("groups-show-hidden", { on: false });
  const hiddenGroups = boards.groups.filter((g) => g.hidden).length;
  const set = (patch: Partial<Filters>) => setFilters({ ...filters, ...patch });

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);
  const wsById = useMemo(() => new Map(workspaces.map((w) => [`${w.hostId}:${w.id}`, w])), [workspaces]);
  const byKey = useMemo(() => new Map(agents.map((a) => [agentKey(a), a])), [agents]);
  const multiHost = hosts.length > 1;

  const scoped = agents.filter(
    (a) =>
      (!filters.host || a.hostId === filters.host) &&
      (!filters.provider || a.provider === filters.provider) &&
      (!filters.workspace || `${a.hostId}:${a.workspaceId}` === filters.workspace),
  );
  // Workspaces that have live agents, newest title first; the filter only lists those.
  const workspaceOptions = useMemo(() => {
    const used = new Set(agents.filter((a) => a.workspaceId && (!filters.host || a.hostId === filters.host)).map((a) => `${a.hostId}:${a.workspaceId}`));
    return workspaces
      .filter((w) => used.has(`${w.hostId}:${w.id}`))
      .map((w) => ({ key: `${w.hostId}:${w.id}`, label: `${workspaceLabel(w, w.directory)}${multiHost && !filters.host ? ` · ${hostById.get(w.hostId)?.label ?? ""}` : ""}` }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [agents, workspaces, filters.host, multiHost, hostById]);
  const counts = Object.fromEntries(BUCKETS.map((b) => [b, scoped.filter((a) => bucketOf(a) === b).length])) as Record<Bucket, number>;
  const nodes = nest(scoped)
    .filter((n) => nodeMatches(n, filters.status, search, boards.notes ?? {}))
    .sort(byPriority);
  const providers = [...new Set(agents.filter((a) => !filters.host || a.hostId === filters.host).map((a) => a.provider))].sort();

  if (connected && hosts.length === 0) {
    return (
      <div className="empty-state">
        <h2>연결된 Paseo가 없습니다</h2>
        <p>Paseo 서버를 추가하세요.</p>
        <a className="button primary" href={href({ page: "hosts" })}>
          호스트 추가
        </a>
      </div>
    );
  }

  const cardProps = { now, boards, showHost: multiHost };

  return (
    <div className={`page wide ${sel.active ? "bulk-on" : ""}`} data-card-size={prefs.cardSize ?? "medium"}>
      <div className="page-header">
        <div>
          <h1 className="hk-visually-hidden">{view === "groups" ? "그룹" : "워크스페이스"}</h1>
          <p className="muted">
            호스트 {hosts.length}개 · 에이전트 {scoped.length}개
          </p>
        </div>
        {view === "groups" ? (
          <div className="page-actions">
            {hiddenGroups ? (
              <button type="button" className="link-btn small" aria-pressed={showHidden.on} onClick={() => setShowHidden({ on: !showHidden.on })}>
                {showHidden.on ? "숨긴 그룹 가리기" : `숨긴 그룹 ${hiddenGroups}개 보기`}
              </button>
            ) : null}
            <NewGroupCard />
          </div>
        ) : null}
      </div>

      <div className="cards">
        {BUCKETS.map((bucket) => (
          <button
            key={bucket}
            className={`card bucket-${bucket} ${filters.status === bucket ? "active" : ""}`}
            onClick={() => set({ status: filters.status === bucket ? "all" : bucket })}
          >
            <span className="card-label">
              <i className={`dot ${bucket}`} />
              {BUCKET_LABEL[bucket]}
            </span>
            <span className="card-count">{counts[bucket]}</span>
          </button>
        ))}
      </div>

      <div className={`toolbar ${filtersOpen ? "filters-open" : ""}`}>
        <input className="search" placeholder="검색" value={search} onChange={(e) => setSearch(e.target.value)} />
        {/* Phones: the selects fold behind 필터 (with how many are set), so the list starts higher. */}
        <button type="button" className={`button filters-toggle ${activeFilters ? "on" : ""}`} aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
          필터{activeFilters ? ` ${activeFilters}` : ""} {filtersOpen ? "▴" : "▾"}
        </button>
        {multiHost ? (
          <select className="filter-select" value={filters.host ?? ""} onChange={(e) => set({ host: e.target.value || null, provider: null, workspace: null })}>
            <option value="">모든 호스트</option>
            {hosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.label}
              </option>
            ))}
          </select>
        ) : null}
        <select className="filter-select" value={filters.workspace ?? ""} onChange={(e) => set({ workspace: e.target.value || null })} aria-label="워크스페이스">
          <option value="">모든 워크스페이스</option>
          {workspaceOptions.map((w) => (
            <option key={w.key} value={w.key}>
              {w.label}
            </option>
          ))}
        </select>
        <button type="button" className={`button ${sel.active ? "primary" : ""}`} onClick={selection.toggleMode}>
          선택
        </button>
        <select className="filter-select" value={filters.provider ?? ""} onChange={(e) => set({ provider: e.target.value || null })} aria-label="프로바이더">
          <option value="">모든 프로바이더</option>
          {providers.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <select className="filter-select" value={prefs.cardSort ?? "manual"} onChange={(e) => setPrefs({ ...prefs, cardSort: e.target.value as CardSort })} aria-label="정렬" title="상자 안 카드 순서">
          {CARD_SORTS.filter(([v]) => view === "groups" || v !== "manual").map(([v, label]) => (
            <option key={v} value={v}>
              정렬: {label}
            </option>
          ))}
        </select>
        <select className="filter-select" value={prefs.cardSize ?? "medium"} onChange={(e) => setPrefs({ ...prefs, cardSize: e.target.value as CardSize })} aria-label="카드 크기" title="카드 크기">
          {CARD_SIZES.map(([v, label]) => (
            <option key={v} value={v}>
              크기: {label}
            </option>
          ))}
        </select>
      </div>

      {sel.active ? <BulkBar boards={boards} /> : null}
      {!connected ? <p className="muted">서버에 연결하는 중…</p> : null}

      {view === "groups" ? (
        <GroupsView sort={prefs.cardSort ?? "manual"} showHidden={showHidden.on} nodes={nodes} boards={boards} byKey={byKey} wsById={wsById} hostById={hostById} cardProps={cardProps} />
      ) : (
        <WorkspacesView nodes={nodes} boards={boards} workspaces={workspaces} hosts={hosts} hostFilter={filters.host} cardProps={cardProps} />
      )}

      <section className="archived-section">
        <button className="link" onClick={() => setShowArchived(!showArchived)}>
          {showArchived ? "▾" : "▸"} 보관된 에이전트
        </button>
        {showArchived ? <Archived hosts={hosts} filterHost={filters.host} search={search} notes={boards.notes ?? {}} now={now} /> : null}
      </section>
    </div>
  );
}
