import { createPortal } from "react-dom";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { PermissionPrompt } from "../components/Permission";
import { CopyButton } from "../components/Copy";
import { FilesPanel } from "../components/FilesPanel";
import { Modal } from "../components/Modal";
import { useMenuKeys } from "../a11y";
import { usePrefs } from "../hooks";
import type { SendBehavior } from "../api";

const SEND_MODES: Array<{ id: SendBehavior; label: string; detail: string }> = [
  { id: "queue", label: "끝나면 보내기", detail: "지금 작업이 끝난 뒤 이어서 전달" },
  { id: "steer", label: "지금 끼어들기", detail: "작업을 멈추지 않고 바로 반영" },
  { id: "interrupt", label: "멈추고 보내기", detail: "지금 작업을 멈추고 이 메시지로 새로 시작" },
];

/** Shown above the input only while the agent works: how the next message is delivered. */
function SendModeLine({ value, onChange }: { value: SendBehavior; onChange: (v: SendBehavior) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const current = SEND_MODES.find((m) => m.id === value) ?? SEND_MODES[0];
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenuKeys(open, list, btn, () => setOpen(false));
  return (
    <div className="send-mode agent-menu" ref={ref}>
      <button ref={btn} type="button" className={`send-mode-btn mode-${value}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="send-mode-dot" aria-hidden="true" />
        작업 중 · <strong>{current.label}</strong> ▾
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list send-mode-list" role="menu" aria-label="작업 중에 보내면">
          <div className="agent-menu-label">작업 중에 보내면</div>
          {SEND_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === value}
              className={m.id === value ? "active" : ""}
              onClick={() => {
                onChange(m.id);
                setOpen(false);
              }}
            >
              <span className="check">{m.id === value ? "✓" : ""}</span>
              <span className="send-mode-text">
                <strong>{m.label}</strong>
                <span className="muted small">{m.detail}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { useLive, useTimelineEvents, type TimelineMessage } from "../live";
import { href, navigate, backHref, isOpen, toolHref } from "../router";
import { BUCKET_LABEL, bucketOf, statusLabel, formatAgo, formatClock, formatDuration, noteOf, turnTiming, type Agent, type Cursor, type ProviderInfo, type PermissionRequest, type TimelineEntry, type TimelineItem } from "../types";
import { Markdown } from "../components/Markdown";
import { TerminalPanel } from "../components/TerminalPanel";

interface Row {
  key: string;
  item: TimelineItem;
  timestamp: string;
}

/** Merges streamed chunks the same way the Paseo app does: consecutive text of one kind joins. */
function appendItem(rows: Row[], item: TimelineItem, timestamp: string, key: string): Row[] {
  const last = rows[rows.length - 1];
  if (last && (item.type === "assistant_message" || item.type === "reasoning") && last.item.type === item.type) {
    const sameMessage = item.type !== "assistant_message" || !("messageId" in item) || (last.item as any).messageId === (item as any).messageId;
    if (sameMessage) {
      const merged = { ...last, item: { ...last.item, text: (last.item as any).text + (item as any).text } as TimelineItem };
      return [...rows.slice(0, -1), merged];
    }
  }
  if (item.type === "tool_call") {
    const index = rows.findIndex((row) => row.item.type === "tool_call" && (row.item as any).callId === item.callId);
    if (index >= 0) {
      const next = rows.slice();
      next[index] = { ...rows[index], item: { ...rows[index].item, ...item } as TimelineItem };
      return next;
    }
  }
  return [...rows, { key, item, timestamp }];
}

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

  const [rows, setRows] = useState<Row[]>([]);
  const [older, setOlder] = useState<{ cursor: Cursor | null; hasOlder: boolean }>({ cursor: null, hasOlder: false });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showTerminal, setShowTerminalRaw] = useState(false);
  const [showFiles, setShowFilesRaw] = useState(false);
  // In the split view, files and terminal open as panes of their own beside the chat.
  const filesOpen = variant === "pane" && isOpen({ hostId, agentId, tool: "files" });
  const termOpen = variant === "pane" && isOpen({ hostId, agentId, tool: "term" });
  // One side panel at a time: files or terminal.
  const setShowTerminal = (v: boolean) => (setShowTerminalRaw(v), v && setShowFilesRaw(false));
  const setShowFiles = (v: boolean) => (setShowFilesRaw(v), v && setShowTerminalRaw(false));
  const bottomRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const seq = useRef(0);

  const toRows = (entries: TimelineEntry[]) =>
    entries.reduce<Row[]>((acc, entry) => appendItem(acc, entry.item, entry.timestamp, `h${entry.seqStart}`), []);

  useEffect(() => {
    let cancelled = false;
    setRows([]);
    setLoading(true);
    setLoadError(null);
    api
      .timeline(hostId, agentId)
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
    } else if (event.type === "replacement" || event.type === "subscription_restored") {
      void api.timeline(hostId, agentId).then((page) => {
        setRows(toRows(page.entries));
        setOlder({ cursor: page.startCursor, hasOlder: page.hasOlder });
      });
    }
  }, [hostId, agentId]);
  useTimelineEvents(hostId, agentId, onEvent);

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

  return (
    <AgentCtx.Provider value={ctxValue}>
    <div className={`agent-page ${variant}`}>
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
        {variant === "pane" ? (
          <div className="pane-actions">
            {paneControls}
            {agent ? <AutoAcceptChip agent={agent} /> : null}
            {agent ? <ModeChip hostId={hostId} agent={agent} /> : null}
            <button
              type="button"
              className={`pane-icon ${noteOf(boards, hostId, agentId) ? "on" : ""}`}
              title="메모"
              aria-label="메모"
              onClick={() => setNoteEditing(true)}
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M5 4h14v11l-5 5H5zM14 20v-5h5M9 9h6M9 13h3" />
              </svg>
            </button>
            {agent ? (
              <a
                className={`pane-icon ${filesOpen ? "on" : ""}`}
                href={toolHref({ hostId, agentId }, "files")}
                title={filesOpen ? "파일 닫기" : "파일 (옆 창)"}
                aria-label="파일"
                aria-pressed={filesOpen}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
              </a>
            ) : null}
            {agent?.workspaceId ? (
              <a
                className={`pane-icon ${termOpen ? "on" : ""}`}
                href={toolHref({ hostId, agentId }, "term")}
                title={termOpen ? "터미널 닫기" : "터미널 (옆 창)"}
                aria-label="터미널"
                aria-pressed={termOpen}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="3" y="4" width="18" height="16" rx="2.5" />
                  <path d="m7 9 3 3-3 3M13 15h4" />
                </svg>
              </a>
            ) : null}
            {agent ? <StarButton hostId={hostId} agentId={agentId} on={(boards.favorites ?? []).includes(`${hostId}:${agentId}`)} /> : null}
            {agent ? (
              <AgentMenu
                hostId={hostId}
                agentId={agentId}
                agent={agent}
                onArchived={() => (location.hash = closeHref ?? href({ page: "dashboard" }))}
              />
            ) : null}
            <a className="pane-icon" href={href({ page: "agent", hostId, agentId })} title="한 페이지에서 보기" aria-label="한 페이지에서 보기">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M14 4h6v6M20 4l-8 8M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4" />
              </svg>
            </a>
            <a className="pane-icon" href={closeHref ?? href({ page: "dashboard" })} title="닫기" aria-label="닫기">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                <path d="M18 6 6 18M6 6l12 12" />
              </svg>
            </a>
          </div>
        ) : null}
        {variant === "page" ? (
          <div className="pane-actions">
            {agent ? <AutoAcceptChip agent={agent} /> : null}
            {agent ? <ModeChip hostId={hostId} agent={agent} /> : null}
            <button
                type="button"
                className={`pane-icon ${noteOf(boards, hostId, agentId) ? "on" : ""}`}
                title="메모"
                aria-label="메모"
                onClick={() => setNoteEditing(true)}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M5 4h14v11l-5 5H5zM14 20v-5h5M9 9h6M9 13h3" />
                </svg>
              </button>
              {agent ? (
                <button
                  type="button"
                  className={`pane-icon ${showFiles ? "on" : ""}`}
                  title={showFiles ? "파일 닫기" : "파일"}
                  aria-label="파일"
                  aria-pressed={showFiles}
                  onClick={() => setShowFiles(!showFiles)}
                >
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                  </svg>
                </button>
              ) : null}
              {agent?.workspaceId ? (
                <button
                  type="button"
                  className={`pane-icon ${showTerminal ? "on" : ""}`}
                  title={showTerminal ? "터미널 닫기" : "터미널"}
                  aria-label="터미널"
                  aria-pressed={showTerminal}
                  onClick={() => setShowTerminal(!showTerminal)}
                >
                  <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="4" width="18" height="16" rx="2.5" />
                    <path d="m7 9 3 3-3 3M13 15h4" />
                  </svg>
                </button>
              ) : null}
            {agent ? <StarButton hostId={hostId} agentId={agentId} on={(boards.favorites ?? []).includes(`${hostId}:${agentId}`)} /> : null}
            {agent ? <AgentMenu hostId={hostId} agentId={agentId} agent={agent} onArchived={() => navigate({ page: "dashboard" })} /> : null}
          </div>
        ) : null}
      </header>

      <NoteBar
        hostId={hostId}
        agentId={agentId}
        note={noteOf(boards, hostId, agentId)}
        editing={noteEditing}
        setEditing={setNoteEditing}
      />

      <div className={`agent-body ${showTerminal || showFiles ? "split" : ""}`}>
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
          {agent?.status === "running" ? <div className="typing muted small">작업 중…</div> : null}
          {agent?.lastError && agent.status === "error" ? <div className="tl-error">{agent.lastError}</div> : null}
          {agent?.queued?.length ? <QueuedMessages agent={agent} /> : null}
          <div ref={bottomRef} />
        </div>
        {showTerminal && agent?.workspaceId ? <TerminalPanel hostId={hostId} workspaceId={agent.workspaceId} /> : null}
        {showFiles && agent ? <FilesPanel hostId={hostId} agentId={agentId} onClose={() => setShowFiles(false)} /> : null}
      </div>

      {agent?.pendingPermissions.map((request) => (
        <PermissionPrompt key={request.id} agent={agent} request={request} />
      ))}
      {agent && !agent.archivedAt ? <Composer hostId={hostId} agentId={agentId} running={agent.status === "running"} agentQueued={agent.queued?.length ?? 0} /> : null}
      {agent?.archivedAt ? <Unarchive hostId={hostId} agentId={agentId} onDone={() => setFetched((f) => (f ? { ...f, archivedAt: null } : f))} /> : null}
    </div>
    </AgentCtx.Provider>
  );
}


/** A small JPEG preview (longest side 360px) kept by the hub, since Paseo does not record inline images. */
function thumbnail(dataUrl: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 360 / Math.max(img.width, img.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      canvas.getContext("2d")?.drawImage(img, 0, 0, canvas.width, canvas.height);
      const out = canvas.toDataURL("image/jpeg", 0.8);
      resolve(out.length < 120_000 ? out : "");
    };
    img.onerror = () => resolve("");
    img.src = dataUrl;
  });
}

/** Batches thumbnail lookups from all visible messages into one request. */
const thumbCache = new Map<string, Promise<string[]>>();
let thumbQueue: Array<{ id: string; resolve: (v: string[]) => void }> = [];
function thumbsFor(id: string): Promise<string[]> {
  let hit = thumbCache.get(id);
  if (!hit) {
    hit = new Promise((resolve) => {
      thumbQueue.push({ id, resolve });
      if (thumbQueue.length === 1)
        setTimeout(() => {
          const batch = thumbQueue;
          thumbQueue = [];
          api
            .thumbs(batch.map((b) => b.id))
            .then((r) => batch.forEach((b) => b.resolve(r.thumbs[b.id] ?? [])))
            .catch(() => batch.forEach((b) => b.resolve([])));
        }, 30);
    });
    thumbCache.set(id, hit);
  }
  return hit;
}

function HubThumbs({ messageId }: { messageId: string }) {
  const [list, setList] = useState<string[]>([]);
  const [zoom, setZoom] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void thumbsFor(messageId).then((v) => live && setList(v));
    return () => {
      live = false;
    };
  }, [messageId]);
  if (!list.length) return null;
  return (
    <div className="msg-images">
      {list.map((src, i) => (
        <button key={i} type="button" className="msg-image" onClick={() => setZoom(src)}>
          <img src={src} alt="첨부 이미지" />
        </button>
      ))}
      {zoom ? (
        <Modal className="image-zoom" label="이미지 크게 보기" closeOnClick onClose={() => setZoom(null)}>
          <img src={zoom} alt="" />
        </Modal>
      ) : null}
    </div>
  );
}

/** Which agent the timeline belongs to, for loading attached images. */
const AgentCtx = createContext<{ hostId: string; agentId: string } | null>(null);

function MessageImages({ images }: { images: Array<{ path: string; fileName?: string }> }) {
  const ctx = useContext(AgentCtx);
  const [zoom, setZoom] = useState<string | null>(null);
  if (!ctx || !images.length) return null;
  const src = (path: string) =>
    `./api/hosts/${encodeURIComponent(ctx.hostId)}/agents/${encodeURIComponent(ctx.agentId)}/image?path=${encodeURIComponent(path)}`;
  return (
    <div className="msg-images">
      {images.map((img) => (
        <button key={img.path} type="button" className="msg-image" onClick={() => setZoom(src(img.path))} title={img.fileName ?? ""}>
          <img src={src(img.path)} alt={img.fileName ?? "첨부 이미지"} loading="lazy" />
        </button>
      ))}
      {zoom ? (
        <Modal className="image-zoom" label="이미지 크게 보기" closeOnClick onClose={() => setZoom(null)}>
          <img src={zoom} alt="" />
        </Modal>
      ) : null}
    </div>
  );
}

function TimelineRow({ item }: { item: TimelineItem }) {
  switch (item.type) {
    case "user_message":
      return (
        <div className="msg user">
          {item.images?.length ? <MessageImages images={item.images} /> : item.messageId ? <HubThumbs messageId={item.messageId} /> : null}
          {item.text ? <div className="bubble">{item.text}</div> : null}
        </div>
      );
    case "assistant_message":
      return (
        <div className="msg assistant">
          <Markdown text={item.text} />
          <CopyButton text={item.text} label="답변 복사" className="msg-copy" />
        </div>
      );
    case "reasoning":
      return (
        <details className="reasoning">
          <summary>생각</summary>
          <div className="pre">{item.text}</div>
        </details>
      );
    case "tool_call":
      return <ToolCall item={item} />;
    case "todo":
      return (
        <div className="todo">
          {item.items.map((task, i) => (
            <div key={i} className={task.completed ? "done" : ""}>
              {task.completed ? "☑" : task.status === "in_progress" ? "◐" : "☐"} {task.text}
            </div>
          ))}
        </div>
      );
    case "error":
      return <div className="tl-error">{item.message}</div>;
    case "notification":
      return <div className={`tl-note ${item.level}`}>{item.message}</div>;
    case "compaction":
      return <div className="tl-note info">컨텍스트 압축 {item.status === "loading" ? "중" : "완료"}</div>;
    default:
      return null;
  }
}

function toolSummary(item: Extract<TimelineItem, { type: "tool_call" }>): string {
  const d = item.detail ?? {};
  switch (d.type) {
    case "shell":
      return d.command ?? "";
    case "read":
    case "edit":
    case "write":
      return d.filePath ?? d.path ?? "";
    case "search":
      return d.query ?? d.pattern ?? "";
    case "fetch":
      return d.url ?? "";
    case "sub_agent":
      return d.description ?? d.subAgentType ?? "";
    case "plain_text":
      return d.label ?? "";
    default:
      return "";
  }
}

function ToolCall({ item }: { item: Extract<TimelineItem, { type: "tool_call" }> }) {
  const summary = toolSummary(item);
  const d = item.detail ?? {};
  const body: string =
    d.type === "shell"
      ? [`$ ${d.command}`, d.output].filter(Boolean).join("\n")
      : d.type === "edit"
        ? (d.unifiedDiff ?? [d.oldString && `- ${d.oldString}`, d.newString && `+ ${d.newString}`].filter(Boolean).join("\n"))
        : d.type === "read" || d.type === "write" || d.type === "search"
          ? (d.content ?? "")
          : d.type === "fetch"
            ? (d.result ?? "")
            : d.type === "sub_agent"
              ? (d.log ?? "")
              : d.type === "plain_text"
                ? (d.text ?? "")
                : JSON.stringify(d.input ?? d, null, 2);
  return (
    <details className={`tool ${item.status}`}>
      <summary>
        <span className={`tool-status ${item.status}`} />
        <span className="tool-name">{item.name}</span>
        <span className="tool-summary">{summary}</span>
      </summary>
      {body ? <pre>{body.slice(0, 20000)}</pre> : null}
      {item.status === "failed" && item.error ? <pre className="error">{String(typeof item.error === "string" ? item.error : JSON.stringify(item.error))}</pre> : null}
    </details>
  );
}


function Composer({ hostId, agentId, running, agentQueued }: { hostId: string; agentId: string; running: boolean; agentQueued?: number }) {
  const [text, setText] = useState("");
  const [images, setImages] = useState<Array<{ mimeType: string; data: string; url: string; thumb: string }>>([]);
  const [prefs] = usePrefs();
  const [behavior, setBehavior] = useState<SendBehavior>(prefs.sendWhileRunning);
  useEffect(() => setBehavior(prefs.sendWhileRunning), [prefs.sendWhileRunning, running]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const addFiles = (files: Iterable<File>) => {
    for (const file of files) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) continue;
      if (file.size > 10 * 1024 * 1024) {
        setError("이미지는 10MB까지");
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const url = String(reader.result);
        void thumbnail(url).then((thumb) =>
          setImages((list) => (list.length >= 6 ? list : [...list, { mimeType: file.type, data: url.slice(url.indexOf(",") + 1), url, thumb }])),
        );
      };
      reader.readAsDataURL(file);
    }
  };
  const draftKey = useMemo(() => `agent-hub:draft:${hostId}:${agentId}`, [hostId, agentId]);
  useEffect(() => setText(sessionStorage.getItem(draftKey) ?? ""), [draftKey]);

  const send = async () => {
    const value = text.trim();
    if (!value && !images.length) return;
    setBusy(true);
    setError(null);
    try {
      await api.send(
        hostId,
        agentId,
        value,
        images.map(({ mimeType, data }) => ({ mimeType, data })),
        images.map((i) => i.thumb).filter(Boolean),
        running || (agentQueued ?? 0) > 0 ? behavior : undefined,
        prefs.queueOneByOne,
      );
      setText("");
      setImages([]);
      sessionStorage.removeItem(draftKey);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="composer"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {running ? <SendModeLine value={behavior} onChange={setBehavior} /> : null}
      {images.length ? (
        <div className="composer-images">
          {images.map((img, i) => (
            <span key={i} className="composer-thumb">
              <img src={img.url} alt="" />
              <button type="button" aria-label="빼기" onClick={() => setImages((list) => list.filter((_, j) => j !== i))}>
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <textarea
        onPaste={(e) => {
          const files = [...e.clipboardData.items].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f);
          if (files.length) {
            e.preventDefault();
            addFiles(files);
          }
        }}
        value={text}
        placeholder="메시지"
        onChange={(e) => {
          setText(e.target.value);
          sessionStorage.setItem(draftKey, e.target.value);
        }}
        onKeyDown={(e) => {
          // On touch keyboards Enter inserts a newline; the send button sends.
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia("(pointer: coarse)").matches) {
            e.preventDefault();
            void send();
          }
        }}
        rows={matchMedia("(pointer: coarse)").matches ? 1 : 3}
        onInput={(e) => {
          // Grow with the text on phones, up to about six lines.
          const t = e.currentTarget;
          if (!matchMedia("(pointer: coarse)").matches) return;
          t.style.height = "auto";
          t.style.height = `${Math.min(t.scrollHeight, 160)}px`;
        }}
        enterKeyHint="enter"
      />
      <div className="composer-actions">
        {error ? <span className="error small">{error}</span> : null}
        <label className="pane-icon composer-attach" title="이미지" aria-label="이미지">
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => (addFiles(e.target.files ?? []), (e.target.value = ""))} />
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2.5" />
            <circle cx="9" cy="10" r="1.8" />
            <path d="m4 18 5-5 4 4 3-3 4 4" />
          </svg>
        </label>
        <button className="button primary" disabled={busy || (!text.trim() && !images.length)} onClick={() => void send()}>
          {busy ? "보내는 중…" : "보내기"}
        </button>
      </div>
    </div>
  );
}

/** Agent name in the header. Double-click or the pencil edits it; Enter saves, Esc cancels. */
function AgentTitle({ hostId, agentId, title }: { hostId: string; agentId: string; title: string | null }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(title ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const start = () => {
    setValue(title ?? "");
    setError(null);
    setEditing(true);
  };
  const save = async () => {
    const name = value.trim();
    if (!name || name === title) return setEditing(false);
    setBusy(true);
    try {
      await api.renameAgent(hostId, agentId, name);
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (editing) {
    return (
      <form
        className="title-edit"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <input
          autoFocus
          value={value}
          maxLength={200}
          disabled={busy}
          aria-label="에이전트 이름"
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && setEditing(false)}
          onBlur={() => void save()}
        />
        {error ? <span className="error small">{error}</span> : null}
      </form>
    );
  }
  return (
    <h2 className="agent-title" onDoubleClick={start} title="더블클릭해서 이름 바꾸기">
      <span>{title || "(제목 없음)"}</span>
      <button type="button" className="icon rename" aria-label="이름 바꾸기" onClick={start}>
        ✎
      </button>
    </h2>
  );
}

type Block = { kind: "one"; row: Row } | { kind: "work"; rows: Row[] };
const isWork = (item: TimelineItem) => item.type === "tool_call" || item.type === "reasoning";

/** Runs of tool calls and reasoning become one collapsible "work" block. */
function groupWork(rows: Row[]): Block[] {
  const out: Block[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (isWork(row.item) && last?.kind === "work") last.rows.push(row);
    else if (isWork(row.item)) out.push({ kind: "work", rows: [row] });
    else out.push({ kind: "one", row });
  }
  // A single step is not worth a summary line.
  return out.map((b) => (b.kind === "work" && b.rows.length === 1 ? { kind: "one", row: b.rows[0] } : b));
}

function WorkGroup({ rows, live }: { rows: Row[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const tools = rows.filter((r) => r.item.type === "tool_call");
  const thoughts = rows.length - tools.length;
  const failed = tools.filter((r) => (r.item as any).status === "failed").length;
  const running = tools.some((r) => (r.item as any).status === "running");
  const names = [...new Set(tools.map((r) => (r.item as any).name as string))].slice(0, 4);
  const expanded = open || live;
  return (
    <div className={`work ${expanded ? "open" : ""}`}>
      <button type="button" className="work-summary" onClick={() => setOpen(!open)} aria-expanded={expanded}>
        <span className={`work-dot ${failed ? "failed" : running || live ? "running" : ""}`} />
        <span className="work-title">
          {tools.length ? `도구 ${tools.length}개` : ""}
          {tools.length && thoughts ? " · " : ""}
          {thoughts ? `생각 ${thoughts}번` : ""}
          {failed ? <span className="work-failed"> · 실패 {failed}</span> : null}
        </span>
        <span className="work-names">{names.join(", ")}</span>
        <span className="work-chevron" aria-hidden="true">
          {expanded ? "▴" : "▾"}
        </span>
      </button>
      {expanded ? (
        <div className="work-body">
          {rows.map((row) => (
            <TimelineRow key={row.key} item={row.item} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** "⋯" menu: mode, stop the running turn, terminal, archive. */
function AgentMenu({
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
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const run = async (fn: () => Promise<unknown>, closeAfter = true) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      if (closeAfter) setOpen(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [stats, setStats] = useState<Awaited<ReturnType<typeof api.stats>> | null>(null);
  useEffect(() => {
    if (open) api.stats(hostId, agentId).then(setStats).catch(() => setStats(null));
  }, [open, hostId, agentId]);
  const when = (iso: string | null | undefined) =>
    iso ? new Date(iso).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
  const running = agent.status === "running" || agent.status === "initializing";
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenuKeys(open, list, btn, () => setOpen(false));
  return (
    <div className="agent-menu" ref={ref}>
      <button ref={btn} type="button" className="pane-icon" aria-label="더 보기" title="더 보기" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="19" cy="12" r="1.8" />
        </svg>
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list" role="menu" aria-label="더 보기">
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
        </div>
      ) : null}
    </div>
  );
}

/** Memo shown under the header. Click to edit; blur or Ctrl/⌘+Enter saves, Esc cancels. */
function NoteBar({
  hostId,
  agentId,
  note,
  editing,
  setEditing,
}: {
  hostId: string;
  agentId: string;
  note: string;
  editing: boolean;
  setEditing: (v: boolean) => void;
}) {
  const [draft, setDraft] = useState(note);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (editing) setDraft(note);
  }, [editing, note]);
  if (!editing && !note) return null;
  const save = () => {
    setEditing(false);
    if (draft.trim() === note) return;
    api.setNote(hostId, agentId, draft).catch((e) => setError((e as Error).message));
  };
  if (!editing)
    return (
      <div className="note-bar" role="button" tabIndex={0} title="메모 수정" onClick={() => setEditing(true)} onKeyDown={(e) => e.key === "Enter" && setEditing(true)}>
        <span className="note-text">{note}</span>
        {error ? <span className="error small">{error}</span> : null}
      </div>
    );
  return (
    <div className="note-bar editing">
      <textarea
        autoFocus
        value={draft}
        maxLength={4000}
        rows={Math.min(6, Math.max(2, draft.split("\n").length))}
        placeholder="메모"
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            save();
          }
        }}
      />
    </div>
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
function ModeChip({ hostId, agent }: { hostId: string; agent: Agent }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modes = useModes(hostId, agent, true);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const current = modes.find((m) => m.id === agent.currentModeId);
  if (!modes.length && !agent.currentModeId) return null;
  const label = current?.label ?? current?.name ?? agent.currentModeId ?? "모드";
  const risky = /bypass|yolo|full|danger|auto/i.test(agent.currentModeId ?? "");
  return <ModeMenu hostId={hostId} agent={agent} modes={modes} open={open} setOpen={setOpen} busy={busy} setBusy={setBusy} error={error} setError={setError} label={label} risky={risky} wrap={ref} />;
}

function ModeMenu({
  hostId,
  agent,
  modes,
  open,
  setOpen,
  busy,
  setBusy,
  error,
  setError,
  label,
  risky,
  wrap,
}: {
  hostId: string;
  agent: Agent;
  modes: Array<{ id: string; label?: string; name?: string }>;
  open: boolean;
  setOpen: (v: boolean) => void;
  busy: boolean;
  setBusy: (v: boolean) => void;
  error: string | null;
  setError: (v: string | null) => void;
  label: string;
  risky: boolean;
  wrap: React.RefObject<HTMLDivElement | null>;
}) {
  const ref = wrap;
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenuKeys(open, list, btn, () => setOpen(false));
  return (
    <div className="agent-menu mode-chip-wrap" ref={ref}>
      <button ref={btn} type="button" className={`mode-chip ${risky ? "risky" : ""}`} title="권한 모드" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {label} ▾
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list" role="menu" aria-label="권한 모드">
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
                  .then(() => setOpen(false))
                  .catch((e) => setError((e as Error).message))
                  .finally(() => setBusy(false));
              }}
            >
              <span className="check">{agent.currentModeId === m.id ? "✓" : ""}</span>
              {m.label ?? m.name ?? m.id}
            </button>
          ))}
          {error ? <div className="error small agent-menu-error">{error}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Paseo's "Auto Accept" for ACP providers (Kiro, OpenCode, Copilot…): approve tool prompts without asking. */
function AutoAcceptChip({ agent }: { agent: Agent }) {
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

/** Messages Paseo holds until the running turn ends: edit, delete, or send one right away. */
function QueuedMessages({ agent }: { agent: Agent }) {
  const list = agent.queued ?? [];
  const running = agent.status === "running" || agent.status === "initializing";
  return (
    <div className="queued">
      <div className="queued-head small">
        <span className="queued-dot" aria-hidden="true" />
        대기 중 {list.length}개 · {list.some((q) => q.hub) ? "작업이 하나 끝날 때마다 하나씩 전달" : running ? "지금 작업이 끝나면 한꺼번에 전달" : "곧 전달"}
      </div>
      {list.map((q, i) => (
        <QueuedItem key={q.id} agent={agent} item={q} index={i} running={running} />
      ))}
    </div>
  );
}

function QueuedItem({ agent, item, index, running }: { agent: Agent; item: { id: string; text: string }; index: number; running: boolean }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(item.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const nowBtn = useRef<HTMLButtonElement>(null);
  const nowList = useRef<HTMLDivElement>(null);
  useMenuKeys(menu, nowList, nowBtn, () => setMenu(false));
  const act = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setMenu(false);
    fn()
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(false));
  };
  if (editing)
    return (
      <div className="msg user queued-msg editing">
        <textarea
          autoFocus
          value={text}
          rows={Math.min(8, Math.max(2, text.split("\n").length))}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") (e.stopPropagation(), setEditing(false), setText(item.text));
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.preventDefault(), act(() => api.editQueued(agent.hostId, agent.id, item.id, text).then(() => setEditing(false))));
          }}
        />
        <div className="queued-actions">
          <button type="button" className="button small" disabled={busy} onClick={() => (setEditing(false), setText(item.text))}>
            취소
          </button>
          <button
            type="button"
            className="button small primary"
            disabled={busy || !text.trim() || text === item.text}
            onClick={() => act(() => api.editQueued(agent.hostId, agent.id, item.id, text).then(() => setEditing(false)))}
          >
            저장
          </button>
        </div>
        {error ? <span className="error small">{error}</span> : null}
      </div>
    );
  return (
    <div className="msg user queued-msg">
      <div className="queued-row">
        <span className="queued-index small">{index + 1}</span>
        <div className="bubble">{item.text}</div>
      </div>
      <div className="queued-actions">
        <button type="button" className="link-btn" disabled={busy} onClick={() => (setText(item.text), setEditing(true))}>
          수정
        </button>
        <button type="button" className="link-btn danger" disabled={busy} onClick={() => act(() => api.withdrawQueued(agent.hostId, agent.id, item.id))}>
          삭제
        </button>
        <span className="agent-menu queued-now">
          <button ref={nowBtn} type="button" className="link-btn" disabled={busy} aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}>
            지금 보내기 ▾
          </button>
          {menu ? (
            <div ref={nowList} className="agent-menu-list" role="menu" aria-label="지금 보내기">
              {running ? (
                <button type="button" role="menuitem" onClick={() => act(() => api.promoteQueued(agent.hostId, agent.id, item.id, "steer"))}>
                  <span className="check" />
                  <span className="send-mode-text">
                    <strong>지금 끼어들기</strong>
                    <span className="muted small">작업을 멈추지 않고 바로 반영</span>
                  </span>
                </button>
              ) : null}
              <button type="button" role="menuitem" onClick={() => act(() => api.promoteQueued(agent.hostId, agent.id, item.id, "interrupt"))}>
                <span className="check" />
                <span className="send-mode-text">
                  <strong>{running ? "멈추고 보내기" : "지금 보내기"}</strong>
                  <span className="muted small">{running ? "지금 작업을 멈추고 이 메시지로 시작" : "바로 전달"}</span>
                </span>
              </button>
            </div>
          ) : null}
        </span>
      </div>
      {error ? <span className="error small">{error}</span> : null}
    </div>
  );
}

/** Provider catalogs per host, fetched once per page load. */
const catalogs = new Map<string, Promise<ProviderInfo[]>>();
const catalogOf = (hostId: string) => {
  let hit = catalogs.get(hostId);
  if (!hit) {
    hit = api.providers(hostId).catch((e) => (catalogs.delete(hostId), Promise.reject(e)));
    catalogs.set(hostId, hit);
  }
  return hit;
};

/** ★ in the header: adds the agent to (or removes it from) the favorites next to the dock. */
function StarButton({ hostId, agentId, on }: { hostId: string; agentId: string; on: boolean }) {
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
      <svg viewBox="0 0 24 24" width="15" height="15" fill={on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z" />
      </svg>
    </button>
  );
}

/** In the header: "14:02 시작 · 3분 12초째" while running (ticks every second), or how long the last turn took. */
function TurnTime({ agent, fallback }: { agent: Agent; fallback: string }) {
  const now = useNow(agent.status === "running" ? 1000 : 30_000);
  const t = turnTiming(agent, now);
  if (!t) return <>{` · ${fallback}`}</>;
  if (t.running && agent.turnStartedAt)
    return (
      <span className="turn-time running" title={t.title}>
        {` · ${formatClock(agent.turnStartedAt, now)} 시작 · ${formatDuration(now - Date.parse(agent.turnStartedAt))}째`}
      </span>
    );
  return (
    <span className="turn-time" title={t.title}>
      {` · ${t.text} · ${fallback}`}
    </span>
  );
}

/** The model name in the header: click to switch model or thinking level. */
function ModelPicker({ agent }: { agent: Agent }) {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState<ProviderInfo | null>(null);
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
      .then((list) => setInfo(list.find((p) => p.provider === agent.provider) ?? null))
      .catch((e) => setError((e as Error).message));
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && !menuRef.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open, agent.hostId, agent.provider]);
  // Warm the catalog as soon as the header shows, so the menu opens with the list ready.
  useEffect(() => {
    void catalogOf(agent.hostId).catch(() => {});
  }, [agent.hostId]);
  const current = info?.models.find((m) => m.id === agent.model);
  const btn = useRef<HTMLButtonElement>(null);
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
      <button ref={btn} type="button" className="model-btn" title="모델 바꾸기" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        {current?.label ?? agent.model ?? agent.provider} ▾
      </button>
      {open ? createPortal(
        <div
          ref={menuRef}
          className="agent-menu-list model-list"
          role="menu"
          style={pos ? { position: "fixed", top: pos.top, left: pos.left, right: "auto", maxHeight: `calc(100vh - ${pos.top + 12}px)` } : undefined}
        >
          <div className="agent-menu-label">모델</div>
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
          {agent.status === "running" ? <div className="muted small agent-menu-error">작업 중이면 다음 메시지부터 적용됩니다.</div> : null}
          {error ? <div className="error small agent-menu-error">{error}</div> : null}
        </div>,
        document.body,
      ) : null}
    </span>
  );
}

/** Archived agents are read-only until restored; restoring keeps the whole conversation. */
function Unarchive({ hostId, agentId, onDone }: { hostId: string; agentId: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="composer archived-bar">
      <span className="muted">보관된 에이전트</span>
      <span className="spacer" />
      {error ? <span className="error small">{error}</span> : null}
      <button
        type="button"
        className="button primary"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          setError(null);
          api
            .unarchive(hostId, agentId)
            .then(onDone)
            .catch((e) => setError((e as Error).message))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "되살리는 중…" : "다시 시작"}
      </button>
    </div>
  );
}
