import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { AgentImage, IMAGE_PATH } from "../../components/AgentImage";
import { api } from "../../api";
import { CopyButton } from "../../components/Copy";
import { SaveToRecord } from "../../components/SaveToRecord";
import { Modal } from "../../components/Modal";
import { type TimelineItem } from "../../types";
import { usePrefs } from "../../hooks";
import { canSpeak, speak, stopSpeaking, useSpeaking } from "../../speech";
import { Linkify, Markdown } from "../../components/Markdown";

export interface Row {
  key: string;
  item: TimelineItem;
  timestamp: string;
}

/** Merges streamed chunks the same way the Paseo app does: consecutive text of one kind joins. */
export function appendItem(rows: Row[], item: TimelineItem, timestamp: string, key: string): Row[] {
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

/** Batches thumbnail lookups from all visible messages into one request. */
export const thumbCache = new Map<string, Promise<string[]>>();

export let thumbQueue: Array<{ id: string; resolve: (v: string[]) => void }> = [];

export function thumbsFor(id: string): Promise<string[]> {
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

export function HubThumbs({ messageId }: { messageId: string }) {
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
export const AgentCtx = createContext<{ hostId: string; agentId: string } | null>(null);

export function MessageImages({ images }: { images: Array<{ path: string; fileName?: string }> }) {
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

export function TimelineRow({ item }: { item: TimelineItem }) {
  switch (item.type) {
    case "user_message":
      // Results the hub sends back to the favorites' controller: a quiet, collapsible note.
      if (item.text?.startsWith("[허브 결과]"))
        return (
          <details className="hub-result">
            <summary>허브 결과</summary>
            <pre>{item.text.slice("[허브 결과]".length).trim()}</pre>
          </details>
        );
      return (
        <div className="msg user">
          {item.images?.length ? <MessageImages images={item.images} /> : item.messageId ? <HubThumbs messageId={item.messageId} /> : null}
          {item.text ? (
            <div className="bubble">
              <Linkify text={item.text} />
            </div>
          ) : null}
        </div>
      );
    case "assistant_message":
      return (
        <div className="msg assistant">
          <Markdown text={item.text} />
          <CopyButton text={item.text} label="답변 복사" className="msg-copy" />
          <SaveToRecord text={item.text} className="msg-copy" />
          <ReadAloud text={item.text} />
        </div>
      );
    case "reasoning":
      return (
        <details className="reasoning">
          <summary>생각</summary>
          {/* Streamed thoughts can grow huge; show the end. */}
          <div className="pre">{item.text.length > 8000 ? `… (앞 ${(item.text.length - 8000).toLocaleString()}자 생략)\n${item.text.slice(-8000)}` : item.text}</div>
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

export function toolSummary(item: Extract<TimelineItem, { type: "tool_call" }>): string {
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

export function ToolCall({ item: listed }: { item: Extract<TimelineItem, { type: "tool_call" }> }) {
  const { hostId, agentId } = useContext(AgentCtx) ?? { hostId: "", agentId: "" };
  // The list clips long output; "전체 보기" fetches the whole call.
  const [whole, setWhole] = useState<typeof listed | null>(null);
  const [fetching, setFetching] = useState<string | null>(null);
  const item = whole ?? listed;
  const clipped = !whole && (listed as any).clipped ? Object.values((listed as any).clipped as Record<string, number>).reduce((a, b) => Math.max(a, b), 0) : 0;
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
  // An image the agent read (Kiro and others leave only the path): shown under the line, no need to open it.
  const shown = useContext(ShownImages);
  const readImage =
    d.type === "read" && typeof d.filePath === "string" && IMAGE_PATH.test(d.filePath) && item.status !== "failed" && !shown.has(listed.callId) ? d.filePath : null;
  return (
    <>
    <details className={`tool ${item.status}`}>
      <summary>
        <span className={`tool-status ${item.status}`} />
        <span className="tool-name">{item.name}</span>
        <span className="tool-summary">{summary}</span>
      </summary>
      {body ? <pre>{whole ? body : body.slice(0, 20000)}</pre> : null}
      {clipped && hostId ? (
        <button
          type="button"
          className="link-btn small tool-full"
          disabled={fetching === "…"}
          onClick={() => {
            setFetching("…");
            api
              .toolCall(hostId, agentId, listed.callId)
              .then((full) => (setWhole(full as typeof listed), setFetching(null)))
              .catch((e) => setFetching((e as Error).message));
          }}
        >
          {fetching === "…" ? "불러오는 중…" : `전체 보기 (${Math.round(clipped / 1024)}KB)`}
        </button>
      ) : null}
      {fetching && fetching !== "…" ? <span className="error small">{fetching}</span> : null}
      {item.status === "failed" && item.error ? <pre className="error">{String(typeof item.error === "string" ? item.error : JSON.stringify(item.error))}</pre> : null}
    </details>
    {readImage ? (
      <div className="tool-image" data-image-path={readImage}>
        <AgentImage src={readImage} alt={readImage.split(/[\\/]/).pop() ?? ""} />
      </div>
    ) : null}
    </>
  );
}

export type Block = { kind: "one"; row: Row } | { kind: "work"; rows: Row[] };

export const isWork = (item: TimelineItem) => item.type === "tool_call" || item.type === "reasoning";

/** Runs of tool calls and reasoning become one collapsible "work" block. */
/**
 * Read tools whose picture the next reply already shows (Claude puts what it read into its reply as a
 * copy under a hashed name), so the tool line does not show it a second time.
 */
export const ShownImages = createContext<Set<string>>(new Set());
export function shownImages(rows: Row[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const it = rows[i].item as { type: string; callId?: string; detail?: { type?: string } };
    if (it.type !== "tool_call" || it.detail?.type !== "read" || !it.callId) continue;
    const next = rows.slice(i + 1).find((r) => r.item.type === "assistant_message" || r.item.type === "user_message");
    if (next?.item.type === "assistant_message" && /!\[[^\]]*\]\(/.test(String((next.item as { text?: string }).text ?? ""))) out.add(it.callId);
  }
  return out;
}

export function groupWork(rows: Row[]): Block[] {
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

export function WorkGroup({ rows, live }: { rows: Row[]; live: boolean }) {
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

/** 읽어주기 under a reply: reads it aloud, again to stop. */
function ReadAloud({ text }: { text: string }) {
  const [prefs] = usePrefs();
  const playing = useSpeaking();
  const id = useMemo(() => `r${text.length}:${text.slice(0, 40)}`, [text]);
  if (!canSpeak()) return null;
  const on = playing === id;
  const voice = prefs.voice ?? { lang: "ko-KR", rate: 1.05, autoRead: false };
  return (
    <button
      type="button"
      className={`copy-btn msg-copy ${on ? "ok" : ""}`}
      title={on ? "읽기 멈추기" : "읽어주기"}
      aria-label={on ? "읽기 멈추기" : "읽어주기"}
      aria-pressed={on}
      onClick={(e) => {
        e.stopPropagation();
        on ? stopSpeaking() : speak(text, { lang: voice.lang, rate: voice.rate, id });
      }}
    >
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 9v6h4l5 4V5L8 9z" />
        {on ? <path d="M17 9l4 6M21 9l-4 6" /> : <path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12" />}
      </svg>
      <span className="copy-label">{on ? "멈추기" : "읽기"}</span>
    </button>
  );
}
