import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import { LATEST_NOTE } from "./patchnotes";
import { useFocusTrap } from "./a11y";
import { api } from "./api";
import { Icon } from "./components/Icon";
import { Panes } from "./components/Panes";
import { Shortcuts } from "./components/Shortcuts";
import { Dock } from "./components/Dock";
import { UsageWidget } from "./components/UsageWidget";
import { resetWidgets, useArranged } from "./floating";
import { ScratchPad } from "./components/ScratchPad";
import { Favorites } from "./components/Favorites";
import { useAutoReload } from "./version";
import { GateError } from "./gate";
import { installDragScroll } from "./dragScroll";
import { Usage } from "./pages/Usage";
import { FavoritesPage } from "./pages/Favorites";
import { disablePush, enablePush, pushState, type PushState } from "./push";
import { useStored, usePrefs } from "./hooks";
import { live, useLive } from "./live";
import { AgentPage } from "./pages/AgentPage";
import { Dashboard } from "./pages/Dashboard";
import { Login } from "./pages/Login";
import { NewAgent } from "./pages/NewAgent";
import { COMPACT_QUERY, href, rememberList, useRoute, type Route } from "./router";
import { bucketOf } from "./types";
import { lazyNamed } from "./lazy";

const NotesPage = lazyNamed<{ id: string | null }>(() => import("./pages/records/Notes"), "NotesPage");
const IdeasPage = lazyNamed<{ id: string | null }>(() => import("./pages/records/Ideas"), "IdeasPage");
const WikiPage = lazyNamed<{ slug: string | null; edit: boolean }>(() => import("./pages/records/Wiki"), "WikiPage");
const Settings = lazyNamed<object>(() => import("./pages/Settings"), "Settings");
const PatchNotes = lazyNamed<object>(() => import("./pages/PatchNotes"), "PatchNotes");
const Hosts = lazyNamed<object>(() => import("./pages/Hosts"), "Hosts");

type AuthState = "checking" | "in" | "out";

export function App() {
  useAutoReload();
  useEffect(() => installDragScroll(), []);
  const [auth, setAuth] = useState<AuthState>("checking");

  useEffect(() => {
    api
      .session()
      .then((s) => setAuth(s.authenticated ? "in" : "out"))
      // A sign-in proxy redirect is handled by the gate (reload); only real failures show the login.
      .catch((e) => !(e instanceof GateError) && setAuth("out"));
    const onLoggedOut = () => setAuth("out");
    const onGate = () => setGate(true);
    window.addEventListener("agent-hub:logged-out", onLoggedOut);
    window.addEventListener("agent-hub:gate", onGate);
    return () => {
      window.removeEventListener("agent-hub:logged-out", onLoggedOut);
      window.removeEventListener("agent-hub:gate", onGate);
    };
  }, []);
  const [gate, setGate] = useState(false);
  const gateBanner = gate ? (
    <div className="gate-banner" role="alert">
      <span>접속 인증이 필요합니다.</span>
      <button className="button primary small" onClick={() => location.reload()}>
        다시 열기
      </button>
    </div>
  ) : null;

  useEffect(() => {
    if (auth === "in") live.start();
    else live.stop();
  }, [auth]);

  if (auth === "checking") return <div className="app">{gateBanner}</div>;
  if (auth === "out")
    return (
      <>
        {gateBanner}
        <Login onLogin={() => setAuth("in")} />
      </>
    );
  return (
    <>
      {gateBanner}
      <Shell onLogout={() => void api.logout().finally(() => setAuth("out"))} />
    </>
  );
}

const WIDE_QUERY = "(min-width: 1200px)";

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

function titleOf(route: Route): string {
  switch (route.page) {
    case "hosts":
      return "호스트";
    case "new":
      return "새 에이전트";
    case "agent":
      return "에이전트";
    case "usage":
      return "사용량";
    case "settings":
      return "설정";
    case "patchnotes":
      return "패치노트";
    case "favorites":
      return "즐겨찾기 에이전트";
    case "notes":
      return "메모장";
    case "ideas":
      return "아이디어";
    case "wiki":
      return "위키";
    default:
      return route.view === "workspaces" ? "워크스페이스" : "그룹";
  }
}

/** hkaiservice app shell: navigation on the left, the list in the middle, the open agent on the right. */
function Shell({ onLogout }: { onLogout: () => void }) {
  const route = useRoute();
  const { connected, agents, hosts } = useLive();
  const wide = useMedia(WIDE_QUERY);
  const compact = useMedia(COMPACT_QUERY);
  const [sidebar, setSidebar] = useStored("shell-sidebar", { collapsed: false });
  // 패치노트: "새" on the menu item until the newest entry was seen. A first visit starts out as seen.
  const [notesSeen, setNotesSeen] = useStored<{ id: string | null }>("patchnotes-seen", { id: null });
  useEffect(() => {
    if (notesSeen.id === null || route.page === "patchnotes") if (notesSeen.id !== LATEST_NOTE) setNotesSeen({ id: LATEST_NOTE });
  }, [notesSeen.id, route.page]);
  const newNotes = notesSeen.id !== null && notesSeen.id !== LATEST_NOTE;
  const [drawer, setDrawer] = useState(false);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const navButton = useRef<HTMLButtonElement>(null);
  const [theme, setTheme] = useStored<{ mode: "auto" | "light" | "dark" }>("theme", { mode: "auto" });
  const [prefs] = usePrefs();
  useEffect(() => {
    if (theme.mode === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme.mode;
  }, [theme.mode]);
  useEffect(() => {
    document.documentElement.style.setProperty("zoom", prefs.scale === 1 ? "" : String(prefs.scale));
    // Inputs stay at 16px on screen whatever the text size (iOS zooms into anything smaller).
    document.documentElement.style.setProperty("--ui-scale", String(prefs.scale || 1));
  }, [prefs.scale]);
  useKeyboardViewport();
  useLayoutReport(route.page);

  const attention = agents.filter((a) => bucketOf(a) === "attention").length;
  const offline = hosts.filter((h) => h.enabled && h.status !== "online").length;
  useEffect(() => {
    document.title = attention ? `(${attention}) Paseo 에이전트허브` : "Paseo 에이전트허브";
  }, [attention]);

  // Following a nav link closes the drawer; Esc closes it too.
  const hash = location.hash;
  useEffect(() => setDrawer(false), [hash, wide]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setDrawer(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [drawer]);

  useEffect(() => {
    if (route.page === "dashboard") rememberList(location.hash || "#/");
  }, [hash]);

  // Phones have no right pane: an agent opened there goes to its own page.
  const open = route.page === "dashboard" ? route.open : [];
  const last = open[open.length - 1];
  useEffect(() => {
    if (compact && last) location.replace(href({ page: "agent", ...last }));
  }, [compact, last]);
  const paneOpen = open.length > 0 && !compact;
  // Widgets: off, in the list's corner, or on the chat side when a chat pane is open (never on phones).
  const widgetsOn = prefs.widgets?.show ?? true;
  // 위젯 위치 (Settings): the list's corner, or the chat side while a chat pane is open.
  const widgetsOnChat = (prefs.widgets?.side ?? "list") === "chat" && paneOpen;
  const widgetArea = (extra: string) => (
    <div className={`dock-area ${prefs.widgetLayout === "column" ? "dock-area--column" : ""} ${extra}`}>
      <ArrangeButton />
      <UsageWidget />
      <ScratchPad />
      <Favorites />
      <Dock />
    </div>
  );
  const [list, setList] = useStored("shell-list", { width: 420, hidden: false });

  const view = route.page === "dashboard" ? route.view : null;
  // The phone drawer is modal: focus goes in, Tab stays in, Esc closes, focus returns to the menu button.
  useFocusTrap(drawer && !wide, sidebarRef, navButton);
  const toggleNav = () => (wide ? setSidebar({ collapsed: !sidebar.collapsed }) : setDrawer(!drawer));
  const navLink = (to: string, label: string, icon: string, current: boolean, badge?: number | string, warn?: boolean) => (
    <li>
      <a className="hk-nav__item" href={to} aria-current={current ? "page" : undefined}>
        <Icon name={icon} />
        <span className="hk-nav__text">{label}</span>
        {badge ? <span className={`hk-badge ${warn ? "hk-badge--danger" : "hk-badge--warning"}`}>{badge}</span> : null}
      </a>
    </li>
  );

  return (
    <div
      className="hk-shell app-shell"
      data-sidebar={!wide || sidebar.collapsed ? "collapsed" : undefined}
      data-drawer={drawer && !wide ? "open" : undefined}
      data-chat="closed"
      data-panes={paneOpen ? (list.hidden ? "full" : "split") : undefined}
      data-route={route.page}
      style={paneOpen && !list.hidden ? ({ "--list-w": `${list.width}px` } as React.CSSProperties) : undefined}
    >
      <div
        ref={sidebarRef}
        className="hk-sidebar"
        id="hk-sidebar"
        role={drawer && !wide ? "dialog" : undefined}
        aria-modal={drawer && !wide ? true : undefined}
        aria-label={drawer && !wide ? "메뉴" : undefined}
        tabIndex={-1}
      >
        <div className="hk-sidebar__header">
          <a className="hk-sidebar__brand" href={href({ page: "dashboard" })}>
            <img className="brand-mark" src="./icon.svg" alt="" width={26} height={26} />
            Paseo 에이전트허브
          </a>
          <button className="hk-btn hk-btn--icon" type="button" data-hk-action="nav-close" aria-label="메뉴 닫기" onClick={() => setDrawer(false)}>
            <Icon name="x" />
          </button>
        </div>
        <nav className="hk-sidebar__body" aria-label="주 메뉴">
          <ul className="hk-nav">
            {navLink(href({ page: "dashboard", view: "groups" }), "그룹", "users", view === "groups", attention)}
            {navLink(href({ page: "dashboard", view: "workspaces" }), "워크스페이스", "folder", view === "workspaces")}
            {navLink(href({ page: "new" }), "새 에이전트", "plus", route.page === "new")}
            {navLink(href({ page: "favorites" }), "즐겨찾기 에이전트", "star", route.page === "favorites")}
          </ul>
          <p className="hk-nav__label">기록</p>
          <ul className="hk-nav">
            {navLink(href({ page: "notes", id: null }), "메모장", "note", route.page === "notes")}
            {navLink(href({ page: "ideas", id: null }), "아이디어", "bulb", route.page === "ideas")}
            {navLink(href({ page: "wiki", slug: null }), "위키", "book", route.page === "wiki")}
          </ul>
          <p className="hk-nav__label">관리</p>
          <ul className="hk-nav">
            {navLink(href({ page: "usage" }), "사용량", "gauge", route.page === "usage")}
            {navLink(href({ page: "hosts" }), "호스트", "server", route.page === "hosts", offline, true)}
            {navLink(href({ page: "settings" }), "설정", "gear", route.page === "settings")}
            {navLink(href({ page: "patchnotes" }), "패치노트", "book", route.page === "patchnotes", newNotes ? "새" : undefined)}
          </ul>
        </nav>
        <div className="hk-sidebar__footer">
          <div className="shell-status">
            <span className={`conn ${connected ? "on" : "off"}`} role="status">{connected ? "실시간 연결됨" : "다시 연결하는 중"}</span>
          </div>
          <PushToggle />
          <button
            className="hk-nav__item"
            type="button"
            onClick={() => {
              const next = theme.mode === "auto" ? "dark" : theme.mode === "dark" ? "light" : "auto";
              setTheme({ mode: next });
              if (next === "auto") delete document.documentElement.dataset.theme;
              else document.documentElement.dataset.theme = next;
            }}
          >
            <Icon name={theme.mode === "light" ? "sun" : "moon"} />
            <span className="hk-nav__text">{theme.mode === "auto" ? "테마: 자동" : theme.mode === "dark" ? "테마: 다크" : "테마: 라이트"}</span>
          </button>
          <button className="hk-nav__item" type="button" onClick={onLogout}>
            <Icon name="logout" />
            <span className="hk-nav__text">로그아웃</span>
          </button>
        </div>
      </div>
      <div className="hk-scrim" aria-hidden="true" onClick={() => setDrawer(false)} />

      <main className="hk-main" id="main" inert={drawer && !wide ? true : undefined}>
        <header className="hk-main__header">
          <button
            ref={navButton}
            className="hk-btn hk-btn--icon"
            type="button"
            data-hk-action="nav-toggle"
            aria-controls="hk-sidebar"
            aria-expanded={wide ? !sidebar.collapsed : drawer}
            aria-label={wide ? (sidebar.collapsed ? "메뉴 열기" : "메뉴 접기") : "메뉴 열기"}
            onClick={toggleNav}
          >
            <Icon name="menu" />
          </button>
          <span className="hk-main__title">{titleOf(route)}</span>
          <div className="hk-main__actions">
            <button
              type="button"
              className="hk-btn hk-btn--sm kbd-hint"
              title="에이전트 찾기"
              onClick={() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }))}
            >
              <kbd>{navigator.platform.toLowerCase().includes("mac") ? "⌘K" : "Ctrl K"}</kbd>
            </button>
          </div>
        </header>
        <div className="hk-main__body">
          {route.page === "dashboard" ? <Dashboard view={route.view} /> : null}
          {route.page === "hosts" ? <Hosts /> : null}
          {route.page === "new" ? <NewAgent /> : null}
          {route.page === "usage" ? <Usage /> : null}
          {route.page === "favorites" ? <FavoritesPage /> : null}
          {route.page === "notes" ? <NotesPage id={route.id} /> : null}
          {route.page === "ideas" ? <IdeasPage id={route.id} /> : null}
          {route.page === "wiki" ? <WikiPage slug={route.slug} edit={!!route.edit} /> : null}
          {route.page === "settings" ? <Settings /> : null}
          {route.page === "patchnotes" ? <PatchNotes /> : null}
          {route.page === "agent" ? <AgentPage key={`${route.hostId}:${route.agentId}`} hostId={route.hostId} agentId={route.agentId} /> : null}
        </div>
        {/* Only beside the agent list: on other pages it would cover the content. */}
        {route.page !== "dashboard" || !widgetsOn || widgetsOnChat ? null : widgetArea("")}
      </main>
      {route.page === "dashboard" && widgetsOn && widgetsOnChat ? widgetArea("dock-area--chat") : null}

      <Shortcuts open={paneOpen ? open : []} />
      {paneOpen ? (
        <Panes
          open={open}
          layout={route.page === "dashboard" ? route.layout : { t: "p", i: 0 }}
          listHidden={list.hidden}
          onToggleList={() => setList({ ...list, hidden: !list.hidden })}
          onResizeList={(width) => setList({ hidden: false, width: Math.max(300, Math.min(width, window.innerWidth - 420)) })}
        />
      ) : null}
    </div>
  );
}

function PushToggle() {
  const [state, setState] = useState<PushState | "busy">("busy");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    pushState().then(setState).catch(() => setState("unsupported"));
  }, []);
  const label =
    state === "on" ? "알림 끄기" : state === "denied" ? "알림 차단됨" : state === "unsupported" ? "알림 미지원" : "알림 켜기";
  return (
    <button
      className="hk-nav__item"
      type="button"
      title={error ?? (state === "denied" ? "브라우저 설정에서 허용" : undefined)}
      disabled={state === "busy" || state === "unsupported"}
      onClick={() => {
        setError(null);
        setState("busy");
        (state === "on" ? disablePush() : enablePush())
          .then(setState)
          .catch((e) => {
            setError((e as Error).message);
            setState("off");
          });
      }}
    >
      <Icon name="bell" />
      <span className="hk-nav__text">{label}</span>
    </button>
  );
}

/** Sidebar link with the fullest limit next to it, so it shows without opening the page. */

/**
 * iOS keeps the page height when the on-screen keyboard opens (and ignores interactive-widget), so
 * the message box floats above an empty band. Follow the visible area instead while it is smaller.
 */
/** Temporary: on a phone, report screen and layout sizes once per screen (see server/routes/debug.ts). */
function useLayoutReport(page: string): void {
  useEffect(() => {
    if (!matchMedia("(pointer: coarse)").matches) return;
    const t = setTimeout(() => {
      const probe = (h: string) => {
        const d = document.createElement("div");
        d.style.cssText = `position:fixed;top:0;left:0;width:0;height:${h};visibility:hidden`;
        document.body.appendChild(d);
        const v = d.offsetHeight;
        d.remove();
        return v;
      };
      const inset = (side: string) => {
        const d = document.createElement("div");
        d.style.cssText = `position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;padding-top:env(safe-area-inset-${side},0px)`;
        document.body.appendChild(d);
        const v = d.offsetHeight;
        d.remove();
        return v;
      };
      const box = (sel: string) => {
        const e = document.querySelector(sel);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        const s = getComputedStyle(e);
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height), pb: s.paddingBottom, mb: s.marginBottom };
      };
      const vv = window.visualViewport;
      const report = {
        page,
        ua: navigator.userAgent,
        standalone: matchMedia("(display-mode: standalone)").matches,
        dpr: devicePixelRatio,
        screen: [screen.width, screen.height],
        inner: [innerWidth, innerHeight],
        outer: [outerWidth, outerHeight],
        vv: vv ? { h: Math.round(vv.height), top: Math.round(vv.offsetTop), scale: vv.scale } : null,
        units: { dvh: probe("100dvh"), svh: probe("100svh"), lvh: probe("100lvh"), pct: probe("100%"), full: probe("var(--hk-viewport-full,100dvh)"), appH: probe("var(--app-h)") },
        safe: { top: inset("top"), bottom: inset("bottom") },
        scrollY,
        keyboard: document.documentElement.dataset.keyboard ?? null,
        boxes: { html: box("html"), body: box("body"), root: box("#root"), shell: box(".app-shell"), main: box(".hk-main"), mainBody: box(".hk-main__body"), page: box(".agent-page"), composer: box(".composer"), textarea: box(".composer textarea") },
      };
      void request("POST", "/api/debug/layout", report).catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [page]);
}

function useKeyboardViewport(): void {
  // If iOS zoomed in anyway (an input, a double tap), snap back to normal size when the input is
  // left or the page changes: rewriting the viewport tag makes Safari re-apply scale 1.
  useEffect(() => {
    if (!matchMedia("(pointer: coarse)").matches) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const base = meta.content;
    const snap = () => {
      if ((window.visualViewport?.scale ?? 1) <= 1.01) return;
      meta.content = `${base.replace(/,?\s*maximum-scale=[\d.]+/, "")}, maximum-scale=1`;
      requestAnimationFrame(() => (meta.content = base));
    };
    const onBlur = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) setTimeout(snap, 50);
    };
    document.addEventListener("focusout", onBlur);
    window.addEventListener("hashchange", snap);
    return () => {
      document.removeEventListener("focusout", onBlur);
      window.removeEventListener("hashchange", snap);
    };
  }, []);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !matchMedia("(pointer: coarse)").matches) return;
    const root = document.documentElement;
    // The full height the app fills (hkaiservice's --hk-viewport-full: 100lvh in an iOS home-screen app).
    // It does not shrink for the keyboard, so the keyboard is measured against it rather than innerHeight.
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;top:0;left:0;width:0;height:var(--hk-viewport-full,100dvh);visibility:hidden;pointer-events:none";
    document.body.appendChild(probe);
    const fit = () => {
      const full = Math.max(window.innerHeight, probe.offsetHeight);
      const keyboard = full - vv.height > 150;
      if (keyboard) {
        // hkaiservice's keyboard height: the shell and everything sized with --app-h follow it.
        root.style.setProperty("--hk-viewport-height", `${Math.round(vv.height)}px`);
        root.dataset.keyboard = "1";
        // iOS scrolls the whole page to show the input; keep the page itself at the top.
        if (window.scrollY) window.scrollTo(0, 0);
      } else {
        root.style.removeProperty("--hk-viewport-height");
        delete root.dataset.keyboard;
        // iOS can leave the page pushed up after the keyboard closes, with an empty band below.
        if (window.scrollY) window.scrollTo(0, 0);
      }
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    fit();
    return () => {
      probe.remove();
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, []);
}

/** Shown once a widget is moved or resized: puts them all back in the row. */
function ArrangeButton() {
  if (!useArranged()) return null;
  return (
    <button type="button" className="dock scratch-chip arrange-chip" onClick={resetWidgets} title="옮긴 위젯을 모두 제자리로, 원래 크기로">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
        <path d="M6 10V4h12v6M15 7l3 3 3-3" />
      </svg>
      정렬
    </button>
  );
}
