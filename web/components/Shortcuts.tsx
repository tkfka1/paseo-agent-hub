import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { selection, getSelection } from "../selection";
import { useLive } from "../live";
import { agentHref, closePaneHref, openAgent, opensInTab, type AgentRef } from "../router";
import { bucketOf, BUCKET_LABEL, BUCKETS, lastActivity } from "../types";
import { ProviderLogo } from "./ProviderLogo";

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

function Overlay({ onClose, children, label }: { onClose: () => void; children: React.ReactNode; label: string }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={label} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      {children}
    </div>
  );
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
      .filter((a) => !needle || [a.title, a.provider, a.model, a.cwd, hostLabel.get(a.hostId), boards.notes?.[`${a.hostId}:${a.id}`]].some((v) => v?.toLowerCase().includes(needle)))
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
  const rows = [
    ...results.map((a) => ({ agent: a, snippet: null as string | null })),
    ...textHits.map((h) => ({ agent: byKey.get(`${h.hostId}:${h.agentId}`)!, snippet: h.snippet })),
  ];
  useEffect(() => {
    list.current?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const go = (i: number, add: boolean) => {
    const a = rows[i]?.agent;
    if (!a) return;
    if (opensInTab()) openAgent({ hostId: a.hostId, agentId: a.id });
    else location.hash = agentHref({ hostId: a.hostId, agentId: a.id }, undefined, add ? "add" : "replace");
    onClose();
  };

  return (
    <Overlay onClose={onClose} label="에이전트 찾기">
      <div className="palette">
        <input
          autoFocus
          value={q}
          placeholder="에이전트 찾기"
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
          {rows.map(({ agent: a, snippet }, i) => {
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
    </Overlay>
  );
}

function Help({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => (e.key === "Escape" || e.key === "?") && onClose();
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
    <Overlay onClose={onClose} label="단축키">
      <div className="palette help">
        <h2>단축키</h2>
        {rows.map(([k, v]) => (
          <div key={k} className="help-row">
            <kbd>{k}</kbd>
            <span>{v}</span>
          </div>
        ))}
      </div>
    </Overlay>
  );
}
