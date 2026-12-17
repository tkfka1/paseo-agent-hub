import { useStored } from "../hooks";
import { useFloating } from "../floating";
import { DockList, useDockLists, type DockLists } from "./Dock";
import { FavoritesList, useFavoriteList } from "./Favorites";
import { ScratchPad } from "./ScratchPad";
import { UsageList, useUsageLines } from "./UsageWidget";
import { toneOf } from "../usage";
import type { Agent } from "../types";

/**
 * Two other ways to show the widgets on a computer (설정 → 위젯 모양), besides the separate floating
 * boxes: one box with tabs (WidgetTabs), or a column of its own beside the agent list (WidgetRail).
 */
export type WidgetTab = "status" | "fav" | "usage" | "memo";

interface WidgetData {
  favorites: Agent[];
  lists: DockLists;
  usage: ReturnType<typeof useUsageLines>;
}

export function useWidgetData(): WidgetData {
  return { favorites: useFavoriteList(), lists: useDockLists(), usage: useUsageLines() };
}

/** The tabs there is something for, in order, each with what it holds. */
export function widgetTabs({ favorites, lists, usage }: WidgetData): Array<{ id: WidgetTab; label: React.ReactNode; name: string }> {
  const { attention, errors, running } = lists;
  return [
    {
      id: "status",
      name: "확인·실행",
      label: (
        <span className="wt-status">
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
          <span className="dock-count running">
            <i className="dot running" />
            실행 {running.length}
          </span>
        </span>
      ),
    },
    ...(favorites.length ? [{ id: "fav" as const, name: "즐겨찾기", label: <span className="dock-count fav">★ {favorites.length}</span> }] : []),
    ...(usage.top != null
      ? [{ id: "usage" as const, name: "사용량", label: <span>사용량 <b className={`uwd-top ${toneOf(usage.top)}`}>{Math.round(usage.top)}%</b></span> }]
      : []),
    { id: "memo", name: "메모", label: <span>메모</span> },
  ];
}

/** What one tab holds. */
export function WidgetBody({ tab, data }: { tab: WidgetTab; data: WidgetData }) {
  const { attention, errors, running } = data.lists;
  if (tab === "fav") return <FavoritesList list={data.favorites} />;
  if (tab === "usage") return <UsageList lines={data.usage.lines} cols={data.usage.cols} />;
  if (tab === "memo") return <ScratchPad sheet />;
  return attention.length || errors.length || running.length ? <DockList lists={data.lists} /> : <p className="muted small wt-empty">확인할 것도, 실행 중인 것도 없습니다.</p>;
}

/** 탭 상자: every widget in one box in the corner, one tab at a time. Folds to its tab row. */
export function WidgetTabs() {
  const data = useWidgetData();
  const tabs = widgetTabs(data);
  const [state, setState] = useStored<{ tab: WidgetTab; collapsed: boolean }>("widget-tabs", { tab: "status", collapsed: false });
  const float = useFloating("tabs");
  const tab = tabs.some((t) => t.id === state.tab) ? state.tab : tabs[0].id;
  return (
    <aside
      ref={float.ref}
      className={`dock widget-tabs ${state.collapsed ? "collapsed" : ""} ${float.floating ? "floating" : ""}`}
      style={state.collapsed ? { ...float.style, height: undefined } : float.style}
      aria-label="위젯"
    >
      <div className="dock-head wt-head" {...float.headProps}>
        <div className="wt-tabs" role="tablist">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={!state.collapsed && t.id === tab}
              title={t.name}
              className={!state.collapsed && t.id === tab ? "on" : ""}
              onClick={() => setState({ tab: t.id, collapsed: !state.collapsed && t.id === tab })}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button type="button" className="dock-caret wt-fold" onClick={() => setState({ tab, collapsed: !state.collapsed })} aria-expanded={!state.collapsed} aria-label={state.collapsed ? "펴기" : "접기"}>
          {state.collapsed ? "▴" : "▾"}
        </button>
      </div>
      {state.collapsed ? null : (
        <div className="wt-body">
          <WidgetBody tab={tab} data={data} />
        </div>
      )}
      {state.collapsed ? null : float.grip}
    </aside>
  );
}

/** 오른쪽 칸: the widgets stacked in a column of their own beside the list, covering nothing. Each section folds. */
export function WidgetRail({ onHide }: { onHide: () => void }) {
  const data = useWidgetData();
  const tabs = widgetTabs(data);
  const [folded, setFolded] = useStored<Partial<Record<WidgetTab, boolean>>>("widget-rail-folded", {});
  return (
    <aside className="widget-rail" aria-label="위젯">
      <div className="wr-top">
        <span className="small muted">위젯</span>
        <button type="button" className="wr-hide" onClick={onHide} title="위젯 칸 숨기기 (위쪽 위젯 버튼으로 다시 엽니다)" aria-label="위젯 칸 숨기기">
          »
        </button>
      </div>
      {tabs.map((t) => (
        <section key={t.id} className={`wr-section ${folded[t.id] ? "folded" : ""}`} data-tab={t.id}>
          <button type="button" className="wr-head" onClick={() => setFolded({ ...folded, [t.id]: !folded[t.id] })} aria-expanded={!folded[t.id]}>
            {t.label}
            <span className="spacer" />
            <span className="dock-caret">{folded[t.id] ? "▸" : "▾"}</span>
          </button>
          {folded[t.id] ? null : (
            <div className="wr-body">
              <WidgetBody tab={t.id} data={data} />
            </div>
          )}
        </section>
      ))}
    </aside>
  );
}
