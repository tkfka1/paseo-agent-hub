import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ImageSource } from "../components/AgentImage";
import { api } from "../api";
import { PermissionPrompt } from "../components/Permission";
import { FilesPanel } from "../components/FilesPanel";
import { ProviderLogo } from "../components/ProviderLogo";
import { PaneIcon } from "../components/PaneIcon";
import { useMedia, useNow, usePrefs } from "../hooks";
import { speak } from "../speech";
import { useLive, useTimelineEvents, type TimelineMessage } from "../live";
import { href, navigate, backHref, isOpen, toolHref } from "../router";
import { BUCKET_LABEL, bucketOf, statusLabel, formatAgo, noteOf, type Cursor, type TimelineEntry } from "../types";

import { type Row, appendItem, TimelineRow, groupWork, WorkGroup, ShownImages, shownImages } from "./agent/timeline";
import { AgentCtx } from "./agent/context";
import { Composer } from "./agent/composer";
import { AgentMenu, ModeChip, AutoAcceptChip, StarButton, ModelPicker } from "./agent/controls";
import { QueuedMessages } from "./agent/queued";
import { SubagentsChip } from "./agent/subagents";
import { AgentSideSheet } from "./agent/sideSheet";
import { cachedTimeline, loadTimeline } from "../timelineCache";
import { lazyNamed } from "../lazy";

/** xterm.js is large; it loads the first time a terminal opens. */
const TerminalPanel = lazyNamed<{ hostId: string; workspaceId: string }>(() => import("../components/TerminalPanel"), "TerminalPanel");
import { TerminalCount, useCloseTerminal } from "../terminals";
import { BrowserPanel, useAgentTabCount } from "../components/BrowserPanel";
import { AgentTitle, NoteBar, TurnTime, Unarchive } from "./agent/header";

/**
 * One agent. `pane` is the right-side panel next to the list; `page` is the full-page view.
 */
export function AgentPage({
  hostId,
  agentId,
  variant = "page",
  closeHref,
  paneControls,
}: {
  hostId: string;
  agentId: string;
  variant?: "page" | "pane";
  closeHref?: string;
  /** Extra controls for the pane header (move handle, reorder buttons). */
  paneControls?: ReactNode;
}) {
  const { agents, hosts, workspaces, boards } = useLive();
  const ctxValue = useMemo(() => ({ hostId, agentId }), [hostId, agentId]);
  const [noteEditing, setNoteEditing] = useState(false);
  const now = useNow();
  const live = agents.find((a) => a.hostId === hostId && a.id === agentId);
  const [fetched, setFetched] = useState<typeof live | null>(null);
  const agent = live ?? fetched ?? null;
  // Looking at a finished (or failed) agent counts as seeing it, like opening it in the Paseo app.
  // Permission requests stay until they are answered.
  const seenKey = agent?.requiresAttention && !agent.pendingPermissions.length && agent.attentionReason !== "permission" ? `${agent.attentionTimestamp ?? agent.updatedAt}` : null;
  useEffect(() => {
    if (!seenKey) return;
    const mark = () => document.visibilityState === "visible" && void api.seen(hostId, agentId).catch(() => {});
    const t = setTimeout(mark, 1200);
    const onShow = () => document.visibilityState === "visible" && mark();
    document.addEventListener("visibilitychange", onShow);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [seenKey, hostId, agentId]);
  const host = hosts.find((h) => h.id === hostId);
  const workspace = agent?.workspaceId ? workspaces.find((w) => w.hostId === hostId && w.id === agent.workspaceId) : undefined;

  const toRows = (entries: TimelineEntry[]) =>
    entries.reduce<Row[]>((acc, entry) => appendItem(acc, entry.item, entry.timestamp, `h${entry.seqStart}`), []);
  // A chat opened before (or hovered just now) shows at once from memory, then refreshes.
  const cached = cachedTimeline(hostId, agentId);
  const [rows, setRows] = useState<Row[]>(() => (cached ? toRows(cached.page.entries) : []));
  const [older, setOlder] = useState<{ cursor: Cursor | null; hasOlder: boolean }>(() =>
    cached ? { cursor: cached.page.startCursor, hasOlder: cached.page.hasOlder } : { cursor: null, hasOlder: false },
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!cached);
  const [showTerminal, setShowTerminalRaw] = useState(false);
  const [showFiles, setShowFilesRaw] = useState(false);
  const [showBrowser, setShowBrowserRaw] = useState(false);
  // In the split view, files and terminal open as panes of their own beside the chat.
  const filesOpen = variant === "pane" && isOpen({ hostId, agentId, tool: "files" });
  const termOpen = variant === "pane" && isOpen({ hostId, agentId, tool: "term" });
  const browserOpen = variant === "pane" && isOpen({ hostId, agentId, tool: "browser" });
  // One side panel at a time: files or terminal.
  const setShowTerminal = (v: boolean) => (setShowTerminalRaw(v), v && (setShowFilesRaw(false), setShowBrowserRaw(false)), setTermBehind(false));
  // A phone has no room for the chat and a terminal at once: the terminal takes the chat's place, and
  // the terminal button switches between the two. Going back to the chat only hides the terminal.
  const phone = useMedia("(max-width: 699.98px)") && variant !== "pane";
  const [termBehind, setTermBehind] = useState(false);
  const termFull = phone && showTerminal && !termBehind;
  const setShowFiles = (v: boolean) => (setShowFilesRaw(v), v && (setShowTerminalRaw(false), setShowBrowserRaw(false)));
  // The hub browser beside the chat, like files: one side panel at a time.
  const setShowBrowser = (v: boolean) => (setShowBrowserRaw(v), v && (setShowTerminalRaw(false), setShowFilesRaw(false)));
  const closeTerm = useCloseTerminal(hostId, agent?.workspaceId, () => {
    if (variant === "pane" && termOpen) location.hash = toolHref({ hostId, agentId }, "term").replace(/^#?/, "#");
    else setShowTerminal(false);
  });
  const bottomRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const seq = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const hit = cachedTimeline(hostId, agentId);
    if (hit) {
      setRows(toRows(hit.page.entries));
      setOlder({ cursor: hit.page.startCursor, hasOlder: hit.page.hasOlder });
    } else setRows([]);
    setLoading(!hit);
    setLoadError(null);
    stick.current = true;
    loadTimeline(hostId, agentId)
      .then((page) => {
        if (cancelled) return;
        setRows(toRows(page.entries));
        setOlder({ cursor: page.startCursor, hasOlder: page.hasOlder });
        if (page.agent) setFetched(page.agent);
        stick.current = true;
      })
      .catch((e) => !cancelled && setLoadError((e as Error).message))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [hostId, agentId]);

  const onEvent = useCallback((message: TimelineMessage) => {
    const event = message.event;
    if (!event) return;
    if (event.type === "timeline" && event.item) {
      seq.current += 1;
      setRows((current) => appendItem(current, event.item, message.timestamp ?? new Date().toISOString(), `l${message.seq ?? seq.current}`));
    } else if (event.type === "replacement" || event.type === "subscription_restored" || event.type === "rewind") {
      // The host rewrote the timeline (or took the chat back to an earlier message): read it from the host, not from the hub's memory.
      void loadTimeline(hostId, agentId, true).then((page) => {
        setRows(toRows(page.entries));
        setOlder({ cursor: page.startCursor, hasOlder: page.hasOlder });
      });
    }
  }, [hostId, agentId]);
  useTimelineEvents(hostId, agentId, onEvent);

  // 새 답 읽어주기 (Settings): when this chat's turn ends, read its last reply aloud.
  const [prefs] = usePrefs();
  const wasRunning = useRef(false);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;
  useEffect(() => {
    const now = agent?.status === "running";
    if (wasRunning.current && !now && prefs.voice?.autoRead) {
      const last = [...rowsRef.current].reverse().find((r) => r.item.type === "assistant_message");
      if (last) speak((last.item as { text: string }).text, { lang: prefs.voice.lang, rate: prefs.voice.rate, id: `auto:${agentId}` });
    }
    wasRunning.current = now;
  }, [agent?.status, prefs.voice, agentId]);

  useEffect(() => {
    if (stick.current) bottomRef.current?.scrollIntoView({ block: "end" });
  }, [rows]);

  // Things below the timeline (held messages, permission prompts, a growing input) change its
  // height without changing its rows; stay pinned to the bottom when the reader was there.
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [timelineEl, setTimelineEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = timelineEl;
    if (!el) return;
    let last = el.clientHeight;
    const ro = new ResizeObserver(() => {
      const h = el.clientHeight;
      if (h !== last && stick.current) el.scrollTop = el.scrollHeight;
      last = h;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [timelineEl]);
  const queuedCount = agent?.queued?.length ?? 0;
  const pendingCount = agent?.pendingPermissions.length ?? 0;
  useEffect(() => {
    const el = timelineRef.current;
    if (el && stick.current) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight));
  }, [queuedCount, pendingCount]);

  const loadOlder = async () => {
    if (!older.cursor) return;
    stick.current = false;
    const page = await api.timeline(hostId, agentId, older.cursor);
    setRows((current) => [...toRows(page.entries), ...current]);
    setOlder({ cursor: page.startCursor, hasOlder: page.hasOlder });
  };

  if (!agent && !loading && loadError) {
    return (
      <div className="page">
        <a href={href({ page: "dashboard" })}>← 목록</a>
        <p className="error">{loadError}</p>
      </div>
    );
  }

  const bucket = agent ? bucketOf(agent) : "idle";

  const toggleTerminal = () => (!showTerminal ? setShowTerminal(true) : phone ? setTermBehind(termFull) : void closeTerm.ask());
  const termButton = agent?.workspaceId ? (
    <button
      type="button"
      className={`pane-icon ${(phone ? termFull : showTerminal) ? "on" : ""}`}
      title={phone ? (termFull ? "채팅으로" : "터미널") : showTerminal ? "터미널 닫기" : "터미널"}
      aria-label="터미널"
      aria-pressed={phone ? termFull : showTerminal}
      onClick={toggleTerminal}
    >
      <PaneIcon name="terminal" />
      <TerminalCount hostId={hostId} workspaceId={agent.workspaceId} />
    </button>
  ) : null;
  const browserTabs = useAgentTabCount(hostId, agentId, agent?.workspaceId ?? null);
  // In the split view the browser opens as a pane of its own beside the chat, like files and terminal.
  const browserButton =
    agent && variant === "pane" && browserTabs.on ? (
      <a
        className={`pane-icon ${browserOpen ? "on" : ""}`}
        href={toolHref({ hostId, agentId }, "browser")}
        title={browserOpen ? "브라우저 닫기" : browserTabs.count ? `브라우저 (옆 창 · 탭 ${browserTabs.count}개)` : "브라우저 (옆 창)"}
        aria-label="브라우저"
        aria-pressed={browserOpen}
      >
        <PaneIcon name="globe" />
        {browserTabs.count ? <span className="term-count" aria-label={`열린 탭 ${browserTabs.count}개`}>{browserTabs.count}</span> : null}
      </a>
    ) : agent && (browserTabs.on || showBrowser) ? (
      <button
        type="button"
        className={`pane-icon ${showBrowser ? "on" : ""}`}
        title={showBrowser ? "브라우저 닫기" : browserTabs.count ? `브라우저 (탭 ${browserTabs.count}개)` : "브라우저"}
        aria-label="브라우저"
        aria-pressed={showBrowser}
        onClick={() => setShowBrowser(!showBrowser)}
      >
        <PaneIcon name="globe" />
        {browserTabs.count ? <span className="term-count" aria-label={`열린 탭 ${browserTabs.count}개`}>{browserTabs.count}</span> : null}
      </button>
    ) : null;
  const archived = () => (variant === "pane" ? (location.hash = closeHref ?? href({ page: "dashboard" })) : navigate({ page: "dashboard" }));
  const shown = useMemo(() => shownImages(rows), [rows]);
  // Images in replies load from this agent's working folder.
  const imageSource = useMemo(() => (agent?.cwd ? { hostId, agentId, cwd: agent.cwd } : null), [hostId, agentId, agent?.cwd]);
  return (
    <AgentCtx.Provider value={ctxValue}>
    <ImageSource.Provider value={imageSource}>
    <div className={`agent-page ${variant}${termFull ? " term-full" : phone && showTerminal ? " term-behind" : ""}${phone && showBrowser ? " browser-full" : ""}`}>
      <header className="agent-head">
        {variant === "page" ? (
          <a className="back" href={backHref({ hostId, agentId })} aria-label="목록으로">
            ←
          </a>
        ) : null}
        {agent ? (
          <span className={`agent-avatar b-${bucket}`} aria-hidden="true">
            <ProviderLogo provider={agent.provider} size={22} />
          </span>
        ) : null}
        <div className="agent-head-main">
          <AgentTitle hostId={hostId} agentId={agentId} title={agent?.title ?? null} />
          <div className="muted small">
            <i className={`dot ${bucket}`} /> <span role="status">{agent ? statusLabel(agent) : BUCKET_LABEL[bucket]}</span>
            {agent ? (
              <>
                {" · "}
                <ModelPicker agent={agent} />
              </>
            ) : null}
            {host ? ` · ${host.label}` : ""}
            {workspace ? ` · ${workspace.title ?? workspace.name}` : agent ? ` · ${agent.cwd}` : ""}
            {agent ? <TurnTime agent={agent} fallback={formatAgo(agent.updatedAt, now)} /> : null}
          </div>
        </div>
        {phone && agent ? (
          <>
            {/* While the terminal is open it stays one tap away, to go back to the chat. */}
            {showTerminal ? termButton : null}
            {showBrowser ? browserButton : null}
            <AgentSideSheet
              hostId={hostId}
              agentId={agentId}
              agent={agent}
              favorite={(boards.favorites ?? []).includes(`${hostId}:${agentId}`)}
              onArchived={archived}
              actions={[
                { key: "memo", label: "메모", icon: <PaneIcon name="memo" size={20} />, on: !!noteOf(boards, hostId, agentId), run: () => setNoteEditing(true) },
                { key: "files", label: "파일", icon: <PaneIcon name="folder" size={20} />, on: showFiles, run: () => setShowFiles(!showFiles) },
                ...(browserTabs.on || showBrowser ? [{ key: "browser", label: browserTabs.count ? `브라우저 ${browserTabs.count}` : "브라우저", icon: <PaneIcon name="globe" size={20} />, on: showBrowser, run: () => setShowBrowser(!showBrowser) }] : []),
                ...(agent.workspaceId ? [{ key: "term", label: termFull ? "채팅으로" : "터미널", icon: <PaneIcon name="terminal" size={20} />, on: termFull, run: toggleTerminal }] : []),
              ]}
            />
          </>
        ) : null}
        {phone && agent ? null : (
        <div className="pane-actions">
          {variant === "pane" ? paneControls : null}
          {agent ? <AutoAcceptChip agent={agent} /> : null}
          {agent ? <SubagentsChip agent={agent} /> : null}
          {agent ? <ModeChip hostId={hostId} agent={agent} /> : null}
          <button type="button" className={`pane-icon ${noteOf(boards, hostId, agentId) ? "on" : ""}`} title="메모" aria-label="메모" onClick={() => setNoteEditing(true)}>
            <PaneIcon name="memo" />
          </button>
          {/* In the split view files and terminal open as panes of their own; on a page they open beside the chat. */}
          {agent ? (
            variant === "pane" ? (
              <a className={`pane-icon ${filesOpen ? "on" : ""}`} href={toolHref({ hostId, agentId }, "files")} title={filesOpen ? "파일 닫기" : "파일 (옆 창)"} aria-label="파일" aria-pressed={filesOpen}>
                <PaneIcon name="folder" />
              </a>
            ) : (
              <button type="button" className={`pane-icon ${showFiles ? "on" : ""}`} title={showFiles ? "파일 닫기" : "파일"} aria-label="파일" aria-pressed={showFiles} onClick={() => setShowFiles(!showFiles)}>
                <PaneIcon name="folder" />
              </button>
            )
          ) : null}
          {agent?.workspaceId ? (
            variant === "pane" ? (
              <a
                className={`pane-icon ${termOpen ? "on" : ""}`}
                href={toolHref({ hostId, agentId }, "term")}
                title={termOpen ? "터미널 닫기" : "터미널 (옆 창)"}
                aria-label="터미널"
                aria-pressed={termOpen}
                onClick={(e) => {
                  if (!termOpen) return;
                  e.preventDefault();
                  void closeTerm.ask();
                }}
              >
                <PaneIcon name="terminal" />
                <TerminalCount hostId={hostId} workspaceId={agent.workspaceId} />
              </a>
            ) : (
              termButton
            )
          ) : null}
          {browserButton}
          {agent ? <StarButton hostId={hostId} agentId={agentId} on={(boards.favorites ?? []).includes(`${hostId}:${agentId}`)} /> : null}
          {agent ? (
            <AgentMenu
              hostId={hostId}
              agentId={agentId}
              agent={agent}
              onArchived={archived}
            />
          ) : null}
          {variant === "pane" ? (
            <>
              <a className="pane-icon" href={href({ page: "agent", hostId, agentId })} title="한 페이지에서 보기" aria-label="한 페이지에서 보기">
                <PaneIcon name="popout" />
              </a>
            </>
          ) : null}
        </div>
        )}
        {/* Its own corner: top right of the title row, also when the buttons wrap to a second row. */}
        {variant === "pane" ? (
          <a className="pane-icon pane-close" href={closeHref ?? href({ page: "dashboard" })} title="닫기" aria-label="닫기">
            <PaneIcon name="close" />
          </a>
        ) : null}
      </header>

      <NoteBar
        hostId={hostId}
        agentId={agentId}
        note={noteOf(boards, hostId, agentId)}
        editing={noteEditing}
        setEditing={setNoteEditing}
      />

      <div className={`agent-body ${(showTerminal && !phone) || showFiles || showBrowser ? "split" : ""}`}>
        <div
          ref={(el) => {
            timelineRef.current = el;
            setTimelineEl(el);
          }}
          className="timeline"
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {older.hasOlder ? (
            <button className="link center-block" onClick={() => void loadOlder()}>
              이전 기록 더 보기
            </button>
          ) : null}
          {loading ? <p className="muted center">불러오는 중…</p> : null}
          {loadError ? <p className="error">{loadError}</p> : null}
          <ShownImages.Provider value={shown}>
          {groupWork(rows).map((block, index, all) =>
            block.kind === "one" ? (
              <TimelineRow key={block.row.key} item={block.row.item} />
            ) : (
              <WorkGroup
                key={block.rows[0].key}
                rows={block.rows}
                live={index === all.length - 1 && agent?.status === "running"}
              />
            ),
          )}
          </ShownImages.Provider>
          {agent?.status === "running" ? <div className="typing muted small">작업 중…</div> : null}
          {agent?.lastError && agent.status === "error" ? <div className="tl-error">{agent.lastError}</div> : null}
          {agent?.queued?.length ? <QueuedMessages agent={agent} /> : null}
          <div ref={bottomRef} />
        </div>
        {showTerminal && agent?.workspaceId ? <TerminalPanel hostId={hostId} workspaceId={agent.workspaceId} /> : null}
        {showFiles && agent ? <FilesPanel hostId={hostId} agentId={agentId} onClose={() => setShowFiles(false)} /> : null}
        {showBrowser && agent ? <BrowserPanel hostId={hostId} agentId={agentId} workspaceId={agent.workspaceId ?? null} onClose={() => setShowBrowser(false)} /> : null}
      </div>

      {agent?.pendingPermissions.map((request) => (
        <PermissionPrompt key={request.id} agent={agent} request={request} />
      ))}
      {agent && !agent.archivedAt ? <Composer
          hostId={hostId}
          agentId={agentId}
          running={agent.status === "running"}
          agentQueued={agent.queued?.length ?? 0}
          canSteer={!host?.steerProviders || host.steerProviders.includes(agent.provider)}
        /> : null}
      {agent?.archivedAt ? <Unarchive hostId={hostId} agentId={agentId} onDone={() => setFetched((f) => (f ? { ...f, archivedAt: null } : f))} /> : null}
    </div>
      {closeTerm.dialog}
    </ImageSource.Provider>
    </AgentCtx.Provider>
  );
}
