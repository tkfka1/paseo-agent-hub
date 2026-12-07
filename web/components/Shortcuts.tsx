import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { selection, getSelection } from "../selection";
import { useLive } from "../live";
import { agentHref, closePaneHref, href, openAgent, opensInTab, type AgentRef } from "../router";
import { bucketOf, BUCKET_LABEL, BUCKETS, lastActivity, type Agent } from "../types";
import { ProviderLogo } from "./ProviderLogo";
import { excerpt, matchesQuery, useRecords } from "../records";
import { Modal } from "./Modal";

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName));

/**
 * Global keys:
 *   ⌘K / Ctrl+K  quick open (Enter swaps the last pane, Shift+Enter adds one)
 *   Esc          close the last pane (when not typing)
 *   Alt+1…6      focus the message box of that pane
 *   /            focus the list search
 *   ?            show these keys
 */
export function Shortcuts({ open }: { open: AgentRef[] }) {
  const [palette, setPalette] = useState(false);
  const [help, setHelp] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((v) => !v);
        return;
      }
      if (e.altKey && /^Digit[1-6]$/.test(e.code)) {
        const pane = document.querySelectorAll<HTMLElement>("[data-pane]")[Number(e.code.slice(5)) - 1];
        if (pane) {
          e.preventDefault();
          pane.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus();
        }
        return;
      }
      // Something closer already handled it (an open menu), or a modal (image zoom) is open.
      if (e.defaultPrevented || document.querySelector("dialog[open]")) return;
      if (typing(e.target) || palette || help) return;
      if (e.key === "Escape" && getSelection().active) {
        e.preventDefault();
        selection.clear();
      } else if (e.key === "Escape" && open.length) {
        e.preventDefault();
        location.hash = closePaneHref(open[open.length - 1]);
      } else if (e.key === "/") {
        const search = document.querySelector<HTMLInputElement>(".toolbar .search");
        if (search) {
          e.preventDefault();
          search.focus();
        }
      } else if (e.key === "?") {
        setHelp(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, palette, help]);

  return (
    <>
      {palette ? <Palette onClose={() => setPalette(false)} /> : null}
      {help ? <Help onClose={() => setHelp(false)} /> : null}
    </>
  );
}

type RecordRow = { kind: "메모" | "아이디어" | "위키"; title: string; snippet: string; href: string };
type Row = { agent: Agent; snippet: string | null } | { record: RecordRow };

/** The line around the first word of `q`, for a search result. */
function snippetOf(q: string, text: string): string {
  const word = q.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const at = word ? text.toLowerCase().indexOf(word) : -1;
  if (at < 0) return excerpt(text, 70);
  const start = Math.max(0, at - 24);
  return `${start ? "…" : ""}${text.slice(start, at + 50).replace(/\s+/g, " ").trim()}…`;
}

function Palette({ onClose }: { onClose: () => void }) {
  const { agents, hosts, boards } = useLive();
  const [q, setQ] = useState("");
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const hostLabel = useMemo(() => new Map(hosts.map((h) => [h.id, h.label])), [hosts]);
  const results = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return agents
      .filter((a) => !a.parentAgentId)
      .filter((a) => !needle || [a.title, a.provider, a.model, a.cwd, a.id, hostLabel.get(a.hostId), boards.notes?.[`${a.hostId}:${a.id}`]].some((v) => v?.toLowerCase().includes(needle)))
      .sort((a, b) => BUCKETS.indexOf(bucketOf(a)) - BUCKETS.indexOf(bucketOf(b)) || lastActivity(b).localeCompare(lastActivity(a)))
      .slice(0, 40);
  }, [agents, q, hostLabel, boards]);
  const [hits, setHits] = useState<Array<{ hostId: string; agentId: string; snippet: string }>>([]);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    setIndex(0);
    const needle = q.trim();
    if (needle.length < 2) return setHits([]);
    setSearching(true);
    const timer = setTimeout(() => {
      api
        .search(needle)
        .then((r) => setHits(r.results))
        .catch(() => setHits([]))
        .finally(() => setSearching(false));
    }, 300);
    return () => clearTimeout(timer);
  }, [q]);
  const byKey = useMemo(() => new Map(agents.map((a) => [`${a.hostId}:${a.id}`, a])), [agents]);
  const titleHits = new Set(results.map((a) => `${a.hostId}:${a.id}`));
  const textHits = hits.filter((h) => !titleHits.has(`${h.hostId}:${h.agentId}`) && byKey.has(`${h.hostId}:${h.agentId}`));
  const notes = useRecords("notes").items;
  const ideas = useRecords("ideas").items;
  const wiki = useRecords("wiki").items;
  // 메모장 · 아이디어 · 위키 matches, after the agents (only while typing).
  const recordRows = useMemo<RecordRow[]>(() => {
    const needle = q.trim();
    if (!needle) return [];
    const out: RecordRow[] = [];
    for (const d of wiki ?? []) if (matchesQuery(needle, d.title, d.tag, d.content)) out.push({ kind: "위키", title: d.title, snippet: snippetOf(needle, d.content), href: href({ page: "wiki", slug: d.slug }) });
    for (const n of notes ?? []) if (matchesQuery(needle, n.title, n.body)) out.push({ kind: "메모", title: n.title, snippet: snippetOf(needle, n.body), href: href({ page: "notes", id: n.id }) });
    for (const i of ideas ?? []) if (matchesQuery(needle, i.title, i.body, i.category)) out.push({ kind: "아이디어", title: i.title, snippet: snippetOf(needle, i.body), href: href({ page: "ideas", id: i.id }) });
    return out.slice(0, 15);
  }, [q, notes, ideas, wiki]);
  const rows: Row[] = [
    ...results.map((a) => ({ agent: a, snippet: null as string | null })),
    ...textHits.map((h) => ({ agent: byKey.get(`${h.hostId}:${h.agentId}`)!, snippet: h.snippet })),
    ...recordRows.map((record) => ({ record })),
  ];
  useEffect(() => {
    list.current?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const go = (i: number, add: boolean) => {
    const row = rows[i];
    if (row && "record" in row) {
      location.hash = row.record.href;
      onClose();
      return;
    }
    const a = row?.agent;
    if (!a) return;
    if (opensInTab()) openAgent({ hostId: a.hostId, agentId: a.id });
    else location.hash = agentHref({ hostId: a.hostId, agentId: a.id }, undefined, add ? "add" : "replace");
    onClose();
  };

  return (
    <Modal onClose={onClose} label="찾기">
      <div className="palette">
        <input
          autoFocus
          value={q}
          placeholder="에이전트, 메모, 위키 찾기"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), setIndex((i) => Math.min(i + 1, rows.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setIndex((i) => Math.max(i - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), go(index, e.shiftKey));
            else if (e.key === "Escape") (e.preventDefault(), onClose());
          }}
        />
        <div className="palette-list" ref={list}>
          {rows.length === 0 ? <div className="muted small palette-empty">{searching ? "찾는 중…" : "없음"}</div> : null}
          {rows.map((row, i) => {
            if ("record" in row)
              return (
                <button key={row.record.href} type="button" className={i === index ? "active" : ""} onMouseMove={() => setIndex(i)} onClick={(e) => go(i, e.shiftKey)}>
                  <span className="palette-kind" aria-hidden="true">
                    {row.record.kind === "위키" ? "📖" : row.record.kind === "메모" ? "📝" : "💡"}
                  </span>
                  <span className="palette-title">
                    {row.record.title}
                    {row.record.snippet ? <span className="palette-snippet">{row.record.snippet}</span> : null}
                  </span>
                  <span className="muted small palette-host">{row.record.kind}</span>
                </button>
              );
            const { agent: a, snippet } = row;
            const b = bucketOf(a);
            return (
              <button
                key={`${a.hostId}:${a.id}`}
                type="button"
                className={i === index ? "active" : ""}
                onMouseMove={() => setIndex(i)}
                onClick={(e) => go(i, e.shiftKey)}
              >
                <ProviderLogo provider={a.provider} />
                <span className="palette-title">
                  {a.title || "(제목 없음)"}
                  {snippet ? <span className="palette-snippet">{snippet}</span> : null}
                </span>
                <span className={`pill ${b}`}>{BUCKET_LABEL[b]}</span>
                <span className="muted small palette-host">{hostLabel.get(a.hostId)}</span>
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "?" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);
  const mod = navigator.platform.toLowerCase().includes("mac") ? "⌘" : "Ctrl";
  const rows: Array<[string, string]> = [
    [`${mod} K`, "찾기 (Shift+Enter 창 추가)"],
    ["Esc", "마지막 창 닫기"],
    ["Alt 1–6", "창 입력칸으로"],
    ["/", "목록 검색"],
    ["?", "단축키"],
  ];
  return (
    <Modal onClose={onClose} label="단축키">
      <div className="palette help">
        <h2>단축키</h2>
        {rows.map(([k, v]) => (
          <div key={k} className="help-row">
            <kbd>{k}</kbd>
            <span>{v}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}
