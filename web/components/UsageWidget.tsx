import { useEffect, useMemo, useState } from "react";
import { api, type UsageHost } from "../api";
import { useStored } from "../hooks";
import { useFloating } from "../floating";
import { COL_LABEL, colOf, splitName, toneOf, type Col } from "../usage";
import { isEmptyPlan, mergeAccounts, usedOf, useUsage, type MergedProvider } from "../usage";
import { ProviderLogo } from "./ProviderLogo";

const COLS: Col[] = ["five", "week", "month"];

interface Line {
  key: string;
  provider: string;
  name: string;
  account: string;
  host: string;
  /** The highest use in each column (several limits can share one). */
  cells: Partial<Record<Col, number>>;
  /** When the limit behind each cell resets (ISO), and its label. */
  resets: Partial<Record<Col, { at: string | null; label: string }>>;
  /** Every limit of the account, for the row's tooltip. */
  limits: Array<{ label: string; used: number; at: string | null }>;
  top: number;
  /** The numbers are not current: the account failed (signed out, limit check failed). */
  problem: string | null;
  /** Where to fix it (mCodex: sign in again). */
  href: string | null;
}

/** "3시간 뒤 (오늘 오후 3:50)", "6일 뒤 (12/15 월 오후 11:00)". */
export function resetText(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "초기화 시각 모름";
  const t = new Date(iso);
  const ms = t.getTime() - now;
  if (!(ms > 0)) return "곧 초기화";
  const h = Math.floor(ms / 3_600_000);
  const rel = h >= 48 ? `${Math.round(h / 24)}일 뒤` : h >= 1 ? `${h}시간 ${Math.round((ms - h * 3_600_000) / 60_000)}분 뒤` : `${Math.max(1, Math.round(ms / 60_000))}분 뒤`;
  const day = new Date(now);
  const sameDay = t.toDateString() === day.toDateString();
  const tomorrow = t.toDateString() === new Date(now + 86_400_000).toDateString();
  const clock = t.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit", hour12: true });
  const date = sameDay ? "오늘" : tomorrow ? "내일" : `${t.getMonth() + 1}/${t.getDate()}(${"일월화수목금토"[t.getDay()]})`;
  return `${rel} (${date} ${clock})`;
}

function linesOf(all: UsageHost[], prefix: string): Line[] {
  const out: Line[] = [];
  // One line per account, however many hosts it is logged in on.
  for (const h of mergeAccounts(all))
    for (const p of h.providers) {
      if (isEmptyPlan(p)) continue;
      const cells: Partial<Record<Col, number>> = {};
      const resets: Line["resets"] = {};
      const limits: Line["limits"] = [];
      for (const w of p.windows) {
        const used = usedOf(w);
        if (used == null) continue;
        const col = colOf(w);
        limits.push({ label: w.label, used, at: w.resetsAt ?? null });
        if (used >= (cells[col] ?? -1)) resets[col] = { at: w.resetsAt ?? null, label: w.label };
        cells[col] = Math.max(cells[col] ?? 0, used);
      }
      const values = Object.values(cells);
      if (!values.length) continue;
      const [full, account] = splitName(p.displayName);
      // "mCodex · Account 1" → "mCodex 1": the widget is narrow, and the account number is what tells them apart.
      const name = full.replace(/ · Account (\d+)$/, " $1");
      const also = (p as MergedProvider).alsoOn ?? [];
      // Signed out: the numbers are from before and say nothing now. Other errors (a 429 when the
      // limit is used up) keep their numbers, which are the point.
      const problem = p.status === "error" && p.action ? "로그인 필요" : p.status === "disabled" ? "꺼짐" : null;
      out.push({ key: `${prefix}:${h.hostId}:${p.providerId}:${p.displayName}`, provider: p.providerId, name, account, host: also.length ? `${h.label} 외 ${also.length}` : h.label, cells, resets, limits, top: Math.max(...values), problem, href: p.action?.href ?? null });
    }
  return out;
}

/** Each tool's use per window, fullest first (for the widget, and the phone's bottom sheet). */
export function useUsageLines(): { lines: Line[]; cols: Col[]; top: number | null } {
  const { hosts } = useUsage(120_000);
  const [local, setLocal] = useState<UsageHost[]>([]);
  useEffect(() => {
    const load = () => void api.localUsage().then((r) => setLocal(r.hosts), () => {});
    load();
    const t = setInterval(load, 300_000);
    // Something changed on a host (an mCodex login finished): read it again now.
    window.addEventListener("agent-hub:usage-changed", load);
    return () => {
      clearInterval(t);
      window.removeEventListener("agent-hub:usage-changed", load);
    };
  }, []);
  // Fullest first; accounts whose numbers are stale (signed out) go last and do not count for 최대.
  const lines = useMemo(() => [...linesOf(hosts ?? [], "p"), ...linesOf(local, "l")].sort((a, b) => Number(!!a.problem) - Number(!!b.problem) || b.top - a.top), [hosts, local]);
  const cols = COLS.filter((c) => lines.some((l) => l.cells[c] != null));
  const current = lines.filter((l) => !l.problem);
  return { lines, cols, top: current.length ? Math.max(...current.map((l) => l.top)) : null };
}

/** The rows: one per account, a bar per window. */
export function UsageList({ lines, cols }: { lines: Line[]; cols: Col[] }) {
  return (
    <div className="dock-list">
      <div className="uwd-cols muted" aria-hidden="true">
        <span />
        {cols.map((c) => (
          <span key={c}>{COL_LABEL[c]}</span>
        ))}
      </div>
      {lines.map((l) => (
        <a
          key={l.key}
          className={`dock-row uwd-row ${l.problem ? "stale" : ""}`}
          href={l.href ?? "#/usage"}
          title={[[l.name, l.account, l.host].filter(Boolean).join(" · "), ...(l.problem ? [`${l.problem}: 아래 숫자는 마지막으로 받은 값입니다`] : []), ...l.limits.map((x) => `${x.label} ${Math.round(x.used)}% · ${resetText(x.at)}`)].join("\n")}
        >
          <ProviderLogo provider={l.provider} size={14} />
          <span className="dock-title">
            {l.name}
            <span className="muted"> · {l.account || l.host}</span>
          </span>
          {l.problem ? <span className="uwd-problem">{l.problem}</span> : null}
          {l.problem ? null : cols.map((c) => {
            const v = l.cells[c];
            return (
              <span key={c} className={`uwd-cell ${v == null ? "" : toneOf(v)}`} title={v == null ? undefined : `${l.resets[c]?.label ?? COL_LABEL[c]} ${Math.round(v)}% · ${resetText(l.resets[c]?.at)}`}>
                {v == null ? (
                  "—"
                ) : (
                  <>
                    <i style={{ width: `${Math.min(100, Math.max(0, v))}%` }} />
                    <b>{Math.round(v)}%</b>
                  </>
                )}
              </span>
            );
          })}
        </a>
      ))}
    </div>
  );
}

/** Bottom-right: each tool's use per window (5시간 / 주간 / 월간), fullest first. Click opens the usage page. */
export function UsageWidget() {
  const [state, setState] = useStored("usage-widget", { collapsed: true });
  const float = useFloating("usage");
  const { lines, cols, top } = useUsageLines();
  if (!lines.length) return null;
  return (
    <aside
      ref={float.ref}
      className={`dock usage-widget ${state.collapsed ? "collapsed" : ""} ${float.floating ? "floating" : ""}`}
      style={state.collapsed ? { ...float.style, height: undefined } : float.style}
      aria-label="사용량"
    >
      <button type="button" className="dock-head" {...float.headProps} onClick={() => setState({ collapsed: !state.collapsed })} aria-expanded={!state.collapsed}>
        <span className="dock-count">사용량</span>
        {top != null ? (
        <b className={`uwd-top ${toneOf(top)}`} title={`가장 많이 쓴 한도: ${lines[0].name} ${lines[0].account || lines[0].host}\n${resetText(lines[0].resets[(Object.keys(lines[0].cells) as Col[]).sort((a, b) => (lines[0].cells[b] ?? 0) - (lines[0].cells[a] ?? 0))[0]]?.at)}`}>
          최대&nbsp;{Math.round(top)}%
        </b>
        ) : null}
        <span className="dock-caret">{state.collapsed ? "▴" : "▾"}</span>
      </button>
      {state.collapsed ? null : <UsageList lines={lines} cols={cols} />}
      {state.collapsed ? null : float.grip}
    </aside>
  );
}
