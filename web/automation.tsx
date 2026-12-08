import { useEffect, useRef, useState } from "react";
import { request } from "./api";
import { useMenu } from "./a11y";
import { useLive } from "./live";
import type { Agent } from "./types";

export interface Schedule {
  id: string;
  enabled: boolean;
  agent: string;
  text: string;
  time: string;
  days: number[];
  once?: string | null;
  mode: "queue" | "steer" | "interrupt";
  lastRun?: string | null;
  lastResult?: string | null;
}
export interface Snippet {
  id: string;
  title: string;
  text: string;
}
export interface AutomationConfig {
  usageAlert: { enabled: boolean; threshold: number; toController: boolean };
  schedules: Schedule[];
  snippets: Snippet[];
  timeZone: string;
}

export const automationApi = {
  get: () => request<AutomationConfig>("GET", "/api/automation"),
  set: (patch: Partial<AutomationConfig>) => request<AutomationConfig>("PUT", "/api/automation", patch),
  checkUsage: () => request<{ hits: Array<{ label: string; used: number }> }>("POST", "/api/automation/usage-check", {}),
};

const listeners = new Set<(c: AutomationConfig) => void>();
let current: AutomationConfig | null = null;
/** Called by the live connection when the hub says the settings changed. */
export function automationChanged(c: AutomationConfig): void {
  current = c;
  listeners.forEach((l) => l(c));
}

/** The hub's automation settings, kept fresh; `save` applies a change. */
export function useAutomation(): { config: AutomationConfig | null; save: (patch: Partial<AutomationConfig>) => Promise<void>; error: string | null } {
  const [config, setConfig] = useState<AutomationConfig | null>(current);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    listeners.add(setConfig);
    if (!current) void automationApi.get().then(automationChanged, (e: Error) => setError(e.message));
    return () => void listeners.delete(setConfig);
  }, []);
  const save = (patch: Partial<AutomationConfig>) =>
    automationApi.set(patch).then(
      (c) => (automationChanged(c), setError(null)),
      (e: Error) => setError(e.message),
    );
  return { config, save, error };
}

const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const MODE: Record<Schedule["mode"], string> = { queue: "끝나면 보내기", steer: "지금 끼어들기", interrupt: "멈추고 보내기" };
const keyOf = (a: Agent) => `${a.hostId}:${a.id}`;

export function whenText(s: Schedule): string {
  if (s.once) return `${s.once} ${s.time} 한 번`;
  if (!s.days.length || s.days.length === 7) return `매일 ${s.time}`;
  return `${s.days.map((d) => DAYS[d]).join("·")} ${s.time}`;
}

/** Settings → 자동화: usage warnings, scheduled messages, saved prompts. */
export function AutomationPanel() {
  const { config, save, error } = useAutomation();
  const { agents } = useLive();
  const list = agents.filter((a) => !a.archivedAt && !a.parentAgentId).sort((a, b) => (a.title ?? "").localeCompare(b.title ?? "", "ko"));
  const name = (key: string) => agents.find((a) => keyOf(a) === key)?.title || "(없는 에이전트)";
  const [draft, setDraft] = useState<Schedule>({ id: "", enabled: true, agent: "", text: "", time: "09:00", days: [1, 2, 3, 4, 5], once: null, mode: "queue" });
  const [snip, setSnip] = useState({ title: "", text: "" });
  const [checked, setChecked] = useState<string | null>(null);
  if (!config) return null;
  const a = config.usageAlert;
  return (
    <section className="panel automation">
      <h2>자동화</h2>
      {error ? <p className="error small">{error}</p> : null}

      <h3>사용량 경고</h3>
      <div className="auto-line">
        <label className="checkbox">
          <input type="checkbox" checked={a.enabled} onChange={(e) => void save({ usageAlert: { ...a, enabled: e.target.checked } })} />
          한도를
        </label>
        <input
          type="number"
          className="auto-num"
          min={50}
          max={100}
          value={a.threshold}
          onChange={(e) => void save({ usageAlert: { ...a, threshold: Math.max(50, Math.min(100, Number(e.target.value) || 90)) } })}
          aria-label="경고 기준 %"
        />
        <span>% 넘게 쓰면 이 기기들에 알림</span>
        <label className="checkbox">
          <input type="checkbox" checked={a.toController} onChange={(e) => void save({ usageAlert: { ...a, toController: e.target.checked } })} />
          관제 에이전트에게도
        </label>
        <button
          type="button"
          className="button small"
          onClick={() => void automationApi.checkUsage().then((r) => setChecked(r.hits.length ? `새로 넘은 한도: ${r.hits.map((h) => `${h.label} ${h.used}%`).join(", ")}` : "새로 넘은 한도가 없습니다"))}
        >
          지금 확인
        </button>
      </div>
      <p className="muted small">5분마다 확인합니다. 같은 한도는 초기화될 때까지 한 번만 알리고, 여러 호스트의 같은 계정은 한 번만 셉니다.{checked ? ` ${checked}` : ""}</p>

      <h3>예약 보내기</h3>
      <p className="muted small">정한 시각에 허브가 에이전트에게 메시지를 보냅니다 ({config.timeZone} 기준). 이어 달리기와 묶으면 매일 도는 흐름을 만들 수 있습니다.</p>
      {config.schedules.length ? (
        <ul className="auto-list">
          {config.schedules.map((s) => (
            <li key={s.id}>
              <label className="checkbox">
                <input type="checkbox" checked={s.enabled} onChange={(e) => void save({ schedules: config.schedules.map((x) => (x.id === s.id ? { ...x, enabled: e.target.checked } : x)) })} />
                <span>
                  <b>{whenText(s)}</b> → {name(s.agent)} <span className="muted">({MODE[s.mode]})</span>
                  <span className="muted small auto-text">{s.text.length > 80 ? `${s.text.slice(0, 80)}…` : s.text}</span>
                  {s.lastRun ? (
                    <span className={`small auto-text ${s.lastResult?.startsWith("실패") ? "error" : "muted"}`}>
                      마지막: {s.lastRun} {s.lastResult}
                    </span>
                  ) : null}
                </span>
              </label>
              <button type="button" className="link-btn small" onClick={() => void save({ schedules: config.schedules.filter((x) => x.id !== s.id) })}>
                빼기
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="auto-form">
        <select value={draft.agent} onChange={(e) => setDraft({ ...draft, agent: e.target.value })} aria-label="받을 에이전트">
          <option value="">받을 에이전트</option>
          {list.map((x) => (
            <option key={keyOf(x)} value={keyOf(x)}>
              {x.title || "(제목 없음)"}
            </option>
          ))}
        </select>
        <input type="time" value={draft.time} onChange={(e) => setDraft({ ...draft, time: e.target.value })} aria-label="시각" />
        <select value={draft.once ? "once" : "repeat"} onChange={(e) => setDraft({ ...draft, once: e.target.value === "once" ? new Date().toISOString().slice(0, 10) : null })} aria-label="반복">
          <option value="repeat">요일마다</option>
          <option value="once">한 번만</option>
        </select>
        {draft.once ? (
          <input type="date" value={draft.once} onChange={(e) => setDraft({ ...draft, once: e.target.value })} aria-label="날짜" />
        ) : (
          <span className="auto-days" role="group" aria-label="요일">
            {DAYS.map((d, i) => (
              <button key={d} type="button" className="hk-chip rec-chip-sm" aria-pressed={draft.days.includes(i)} onClick={() => setDraft({ ...draft, days: draft.days.includes(i) ? draft.days.filter((x) => x !== i) : [...draft.days, i].sort() })}>
                {d}
              </button>
            ))}
          </span>
        )}
        <select value={draft.mode} onChange={(e) => setDraft({ ...draft, mode: e.target.value as Schedule["mode"] })} aria-label="작업 중이면">
          {Object.entries(MODE).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </div>
      <textarea className="auto-textarea" rows={2} value={draft.text} placeholder="보낼 메시지" onChange={(e) => setDraft({ ...draft, text: e.target.value })} />
      <div>
        <button
          type="button"
          className="button small"
          disabled={!draft.agent || !draft.text.trim()}
          onClick={() => void save({ schedules: [...config.schedules, { ...draft, text: draft.text.trim() }] }).then(() => setDraft({ ...draft, text: "" }))}
        >
          예약 추가
        </button>
      </div>

      <h3>지시 모음</h3>
      <p className="muted small">자주 보내는 지시를 저장해 두면 채팅 입력창의 ☰ 버튼과 즐겨찾기 여러 개 보내기에서 고를 수 있습니다.</p>
      {config.snippets.length ? (
        <ul className="auto-list">
          {config.snippets.map((s) => (
            <li key={s.id}>
              <span>
                <b>{s.title}</b> <span className="muted small auto-text">{s.text.length > 100 ? `${s.text.slice(0, 100)}…` : s.text}</span>
              </span>
              <button type="button" className="link-btn small" onClick={() => void save({ snippets: config.snippets.filter((x) => x.id !== s.id) })}>
                빼기
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="auto-form">
        <input value={snip.title} placeholder="이름 (예: 테스트 돌리기)" onChange={(e) => setSnip({ ...snip, title: e.target.value })} aria-label="지시 이름" />
      </div>
      <textarea className="auto-textarea" rows={2} value={snip.text} placeholder="지시 내용" onChange={(e) => setSnip({ ...snip, text: e.target.value })} />
      <div>
        <button
          type="button"
          className="button small"
          disabled={!snip.title.trim() || !snip.text.trim()}
          onClick={() => void save({ snippets: [...config.snippets, { id: "", title: snip.title.trim(), text: snip.text.trim() }] }).then(() => setSnip({ title: "", text: "" }))}
        >
          지시 추가
        </button>
      </div>
    </section>
  );
}

/** ☰ in a message box: pick a saved prompt; it is put into the box (not sent). */
export function SnippetPicker({ onPick }: { onPick: (text: string) => void }) {
  const { config } = useAutomation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useMenu(open, () => setOpen(false), { inside: [ref], menu, trigger: btn });
  const list = config?.snippets ?? [];
  if (!list.length) return null;
  return (
    <div className="agent-menu snippet-picker" ref={ref}>
      <button ref={btn} type="button" className="pane-icon" title="지시 모음" aria-label="지시 모음" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
          <path d="M5 7h14M5 12h14M5 17h9" />
        </svg>
      </button>
      {open ? (
        <div ref={menu} className="agent-menu-list snippet-list" role="menu" aria-label="지시 모음">
          {list.map((s) => (
            <button key={s.id} type="button" role="menuitem" title={s.text} onClick={() => (onPick(s.text), setOpen(false))}>
              <b>{s.title}</b>
              <span className="muted small">{s.text.length > 60 ? `${s.text.slice(0, 60)}…` : s.text}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
