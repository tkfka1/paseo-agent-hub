import { useEffect, useState } from "react";
import { api, type UsageHost, type UsageProvider, type UsageWindow } from "../api";
import { ProviderLogo } from "../components/ProviderLogo";
import { useNow } from "../hooks";
import { isEmptyPlan, mergeAccounts, usedOf, useUsage, type MergedHost, type MergedProvider } from "../usage";
import { useStored } from "../hooks";

type LocalHost = UsageHost & { at: string | null; pending?: boolean };
export type Col = "five" | "week" | "month";

export const COL_LABEL: Record<Col, string> = { five: "5시간", week: "주간", month: "월간" };

export const toneOf = (used: number | null) => (used == null ? "" : used >= 90 ? "bad" : used >= 70 ? "warn" : "ok");

/** "3시간 뒤" / "2일 뒤", and the exact time for the tooltip. */
function resetIn(iso: string | null | undefined, now: number): { short: string; full: string } {
  if (!iso) return { short: "", full: "" };
  const t = new Date(iso);
  const ms = t.getTime() - now;
  if (!(ms > 0)) return { short: "", full: "" };
  const h = Math.floor(ms / 3_600_000);
  const short = h >= 48 ? `${Math.round(h / 24)}일 뒤` : h >= 1 ? `${h}시간 뒤` : `${Math.max(1, Math.round(ms / 60_000))}분 뒤`;
  const full = `${t.getMonth() + 1}/${t.getDate()}(${"일월화수목금토"[t.getDay()]}) ${t.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false })} 초기화`;
  return { short, full };
}

const ago = (at: number | null, now: number) => {
  if (!at) return "";
  const m = Math.round((now - at) / 60_000);
  return m < 1 ? "방금" : m < 60 ? `${m}분 전` : `${Math.round(m / 60)}시간 전`;
};

/** Which column a limit goes in, from its label ("Session", "Gemini · 5h", "Weekly", "월간 크레딧", …). */
export function colOf(w: UsageWindow): Col {
  const s = `${w.id} ${w.label}`.toLowerCase();
  if (/5\s*h|session|hour|시간/.test(s)) return "five";
  if (/week|7\s*d|주간/.test(s)) return "week";
  return "month";
}

/** "Gemini · Weekly" -> family "Gemini". Limits of one family share a row. */
const familyOf = (w: UsageWindow) => (w.label.includes(" · ") ? w.label.split(" · ")[0].trim() : "");

/** "Claude (someone@example.com)" -> ["Claude", "someone@example.com"] */
export function splitName(name: string): [string, string] {
  const m = name.match(/^(.*?)\s*\((.*)\)\s*$/);
  return m ? [m[1], m[2]] : [name, ""];
}

type Row = { family: string; cells: Partial<Record<Col, UsageWindow>>; note?: string; noteTone?: string };

function rowsOf(p: UsageProvider): Row[] {
  const byFamily = new Map<string, Row>();
  for (const w of p.windows) {
    const f = familyOf(w);
    const row = byFamily.get(f) ?? { family: f, cells: {} };
    const col = colOf(w);
    if (!row.cells[col]) row.cells[col] = w;
    byFamily.set(f, row);
  }
  const extra = [
    ...p.balances.filter((b) => (b.limit ?? 0) > 0 || (b.remaining ?? 0) > 0).map((b) => `${b.label} ${b.remaining ?? "—"}${b.limit != null ? ` / ${b.limit}` : ""} ${b.unit}`.trim()),
    ...p.details
      .filter((d) => !/reset/i.test(d.id) && !/^0\s*\/\s*0$/.test(d.value.trim()) && !/^(disabled|off|none)$/i.test(d.value.trim()))
      .map((d) => `${d.label} ${d.value}`),
  ].join(" · ");
  const rows = [...byFamily.values()];
  const error = p.error ? p.error : "";
  if (!rows.length) return [{ family: "", cells: {}, note: [error, extra].filter(Boolean).join(" · ") || "한도 정보 없음", noteTone: error && p.status === "error" ? "error" : "" }];
  if (extra || error) rows[rows.length - 1].note = [error, extra].filter(Boolean).join(" · ");
  return rows;
}

function Cell({ w, now, label }: { w?: UsageWindow; now: number; label?: string }) {
  if (!w) return <td className="uw muted" data-label={label}>—</td>;
  const used = usedOf(w);
  const r = resetIn(w.resetsAt, now);
  return (
    <td className="uw" data-label={label} title={`${w.label}${r.full ? ` · ${r.full}` : ""}`}>
      <span className="q">
        <span className="track">
          <i className={toneOf(used)} style={{ width: `${Math.min(100, Math.max(0, used ?? 0))}%` }} />
        </span>
        <b className={`pct ${toneOf(used)}`}>{used == null ? "—" : `${Math.round(used)}%`}</b>
        <span className="rs">{r.short}</span>
      </span>
    </td>
  );
}

/** One table: host → tool → limit family, columns 5시간 / 주간 / 월간. */
function UsageTable({ hosts, now, showEmpty, at, local }: { hosts: UsageHost[]; now: number; showEmpty: boolean; at: (h: UsageHost) => number | null; local?: boolean }) {
  const body: React.ReactNode[] = [];
  // Only the columns this table has numbers for (the internal table is often monthly only).
  const all = hosts.flatMap((h) => h.providers.filter((p) => local || showEmpty || !isEmptyPlan(p)).flatMap(rowsOf));
  const cols = (["five", "week", "month"] as Col[]).filter((c) => all.some((r) => r.cells[c]));
  const showFamily = all.some((r) => r.family);
  const span = cols.length || 1;
  for (const h of hosts) {
    const providers = h.providers.filter((p) => local || showEmpty || !isEmptyPlan(p));
    const blocks = providers.map((p) => ({ p, rows: rowsOf(p) }));
    const total = blocks.reduce((n, b) => n + b.rows.length, 0);
    const pending = (h as LocalHost).pending;
    const hostCell = (span: number) => (
      <td className="uh" rowSpan={span}>
        <b>{h.label}</b>
        {h.error && span > 0 && blocks.length ? <span className="sub error">{h.error}</span> : null}
      </td>
    );
    if (!total) {
      const msg =
        h.error ??
        (pending
          ? "아직 조회 전입니다. 곧 채워집니다."
          : (h as MergedHost).merged
            ? "모두 위 호스트와 같은 계정입니다."
            : local
              ? "Kiro·OpenCode가 설치돼 있지 않습니다."
              : "한도를 알려 주는 제공자가 없습니다.");
      body.push(
        <tr key={h.hostId} className="first">
          {hostCell(1)}
          <td colSpan={2 + (showFamily ? 1 : 0) + span} className={h.error ? "error small" : "muted small"}>
            {msg}
          </td>
        </tr>,
      );
      continue;
    }
    let first = true;
    for (const { p, rows } of blocks) {
      const [name, account] = splitName(p.displayName);
      rows.forEach((row, k) => {
        body.push(
          <tr key={`${h.hostId}:${p.providerId}:${p.displayName}:${k}`} className={first ? "first" : k === 0 ? "tool-first" : ""}>
            {first ? hostCell(total) : null}
            {k === 0 ? (
              <td className="ut" rowSpan={rows.length}>
                <span className="usage-tool">
                  <ProviderLogo provider={p.providerId} size={18} />
                  <span className="usage-tool-name">
                    <b>{name}</b>
                    {account || p.planLabel ? (
                      <span className="sub muted">
                        {account}
                        {account && p.planLabel ? " · " : ""}
                        {p.planLabel}
                      </span>
                    ) : null}
                    {rows.some((r) => r.note && Object.keys(r.cells).length) ? (
                      <span className={`sub ${p.status === "error" ? "error" : "muted"}`}>{rows.find((r) => r.note && Object.keys(r.cells).length)!.note}</span>
                    ) : null}
                  </span>
                </span>
              </td>
            ) : null}
            {showFamily ? <td className="uf" data-label="구분">{row.family || <span className="muted">—</span>}</td> : null}
            {row.note && !Object.keys(row.cells).length ? (
              <td colSpan={span} className={`un ${row.noteTone === "error" ? "error" : "muted"}`}>
                {row.note}
              </td>
            ) : cols.length ? (
              cols.map((c) => <Cell key={c} w={row.cells[c]} now={now} label={COL_LABEL[c]} />)
            ) : (
              <td className="uw muted">—</td>
            )}
            {first ? (
              <td className="ua muted" rowSpan={total}>
                {ago(at(h), now)}
              </td>
            ) : null}
          </tr>,
        );
        first = false;
      });
    }
  }
  return (
    <div className="tbl-wrap">
      <table className="usage-tbl" style={{ minWidth: 410 + (showFamily ? 110 : 0) + span * 200 }}>
        <colgroup>
          <col style={{ width: 120 }} />
          <col style={{ width: 220 }} />
          {showFamily ? <col style={{ width: 110 }} /> : null}
          {Array.from({ length: span }, (_, k) => (
            <col key={k} />
          ))}
          <col style={{ width: 70 }} />
        </colgroup>
        <thead>
          <tr>
            <th>호스트</th>
            <th>도구</th>
            {showFamily ? <th>구분</th> : null}
            {cols.length ? cols.map((c) => <th key={c}>{COL_LABEL[c]}</th>) : <th>한도</th>}
            <th className="r">수집</th>
          </tr>
        </thead>
        <tbody>{body}</tbody>
      </table>
    </div>
  );
}

/**
 * One row per account (provider), however many hosts it is logged in on; the hosts are listed small
 * under it. Hosts with an error or nothing to show get a short line at the end.
 */
function AccountTable({ hosts, now, showEmpty, at, local }: { hosts: UsageHost[]; now: number; showEmpty: boolean; at: (h: UsageHost) => number | null; local?: boolean }) {
  const merged = mergeAccounts(hosts);
  const items = merged.flatMap((h) =>
    h.providers.filter((p) => local || showEmpty || !isEmptyPlan(p)).map((p) => ({ h, p, rows: rowsOf(p), hostNames: [h.label, ...((p as MergedProvider).alsoOn ?? [])] })),
  );
  // Same tools together (Claude, then Codex accounts, …), fullest first inside a tool.
  const top = (rows: Row[]) => Math.max(-1, ...rows.flatMap((r) => Object.values(r.cells).map((w) => usedOf(w!) ?? -1)));
  items.sort((a, b) => a.p.providerId.localeCompare(b.p.providerId) || top(b.rows) - top(a.rows));
  const all = items.flatMap((i) => i.rows);
  const cols = (["five", "week", "month"] as Col[]).filter((c) => all.some((r) => r.cells[c]));
  const showFamily = all.some((r) => r.family);
  const span = cols.length || 1;
  const quiet = merged.filter((h) => h.error || !h.providers.some((p) => local || showEmpty || !isEmptyPlan(p)));
  const body: React.ReactNode[] = [];
  for (const { h, p, rows, hostNames } of items) {
    const [name, account] = splitName(p.displayName);
    rows.forEach((row, k) => {
      body.push(
        <tr key={`${h.hostId}:${p.providerId}:${p.displayName}:${k}`} className={k === 0 ? "first" : ""}>
          {k === 0 ? (
            <td className="ut" rowSpan={rows.length}>
              <span className="usage-tool">
                <ProviderLogo provider={p.providerId} size={18} />
                <span className="usage-tool-name">
                  <b>{name}</b>
                  {account || p.planLabel ? (
                    <span className="sub muted">
                      {account}
                      {account && p.planLabel ? " · " : ""}
                      {p.planLabel}
                    </span>
                  ) : null}
                  <span className="usage-hosts" title="이 계정이 로그인된 호스트">
                    {hostNames.map((n) => (
                      <span key={n} className="usage-host-chip">
                        {n}
                      </span>
                    ))}
                  </span>
                  {rows.some((r) => r.note && Object.keys(r.cells).length) ? (
                    <span className={`sub ${p.status === "error" ? "error" : "muted"}`}>{rows.find((r) => r.note && Object.keys(r.cells).length)!.note}</span>
                  ) : null}
                </span>
              </span>
            </td>
          ) : null}
          {showFamily ? <td className="uf" data-label="구분">{row.family || <span className="muted">—</span>}</td> : null}
          {row.note && !Object.keys(row.cells).length ? (
            <td colSpan={span} className={`un ${row.noteTone === "error" ? "error" : "muted"}`}>
              {row.note}
            </td>
          ) : cols.length ? (
            cols.map((c) => <Cell key={c} w={row.cells[c]} now={now} label={COL_LABEL[c]} />)
          ) : (
            <td className="uw muted">—</td>
          )}
          {k === 0 ? (
            <td className="ua muted" rowSpan={rows.length}>
              {ago(at(h), now)}
            </td>
          ) : null}
        </tr>,
      );
    });
  }
  return (
    <>
      {items.length ? (
        <div className="tbl-wrap">
          <table className="usage-tbl" style={{ minWidth: 290 + (showFamily ? 110 : 0) + span * 200 }}>
            <colgroup>
              <col style={{ width: 240 }} />
              {showFamily ? <col style={{ width: 110 }} /> : null}
              {Array.from({ length: span }, (_, k) => (
                <col key={k} />
              ))}
              <col style={{ width: 70 }} />
            </colgroup>
            <thead>
              <tr>
                <th>도구 · 계정</th>
                {showFamily ? <th>구분</th> : null}
                {cols.length ? cols.map((c) => <th key={c}>{COL_LABEL[c]}</th>) : <th>한도</th>}
                <th className="r">수집</th>
              </tr>
            </thead>
            <tbody>{body}</tbody>
          </table>
        </div>
      ) : null}
      {quiet.length ? (
        <p className="muted small usage-quiet">
          {quiet.map((h, i) => (
            <span key={h.hostId}>
              {i ? " · " : ""}
              <b>{h.label}</b>{" "}
              <span className={h.error ? "error" : ""}>
                {h.error ??
                  ((h as LocalHost).pending
                    ? "아직 조회 전"
                    : (h as MergedHost).merged
                      ? "다른 호스트와 같은 계정"
                      : local
                        ? "Kiro·OpenCode 없음"
                        : "한도를 알려 주는 제공자 없음")}
              </span>
            </span>
          ))}
        </p>
      ) : null}
    </>
  );
}

/** Kiro and OpenCode numbers, collected by the hub in the background. */
function useLocalUsage(): { hosts: LocalHost[] | null; refresh: () => Promise<unknown> } {
  const [hosts, setHosts] = useState<LocalHost[] | null>(null);
  const load = (refresh = false) => api.localUsage(refresh).then((r) => setHosts(r.hosts));
  useEffect(() => {
    void load().catch(() => setHosts([]));
    const t = setInterval(() => void load().catch(() => {}), 60_000);
    return () => clearInterval(t);
  }, []);
  return { hosts, refresh: () => load(true) };
}

export function Usage() {
  const { hosts, at, refresh } = useUsage(120_000);
  const local = useLocalUsage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const [view, setView] = useStored("usage-view", { merge: true });
  const mergedCount = view.merge ? [...mergeAccounts(hosts ?? []), ...mergeAccounts(local.hosts ?? [])].reduce((n, h) => n + (h.merged ?? 0), 0) : 0;
  const now = useNow(30_000);
  const hiddenCount = (hosts ?? []).reduce((n, h) => n + h.providers.filter(isEmptyPlan).length, 0);
  return (
    <div className="page usage-page">
      <div className="page-header">
        <h1 className="hk-visually-hidden">사용량</h1>
        <span className="spacer" />
        <button
          className="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            Promise.all([refresh(), local.refresh()])
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "불러오는 중…" : "새로고침"}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}

      <p className="muted small usage-merge">
        <button type="button" className="link-btn" onClick={() => setView({ merge: !view.merge })}>
          {view.merge ? "호스트별로 보기" : "계정별로 보기"}
        </button>
        {view.merge && mergedCount ? ` · 같은 계정 ${mergedCount}개를 한 줄로 합쳤습니다` : ""}
      </p>

      <h2 className="usage-section">
        Paseo 기본 지원
        {hiddenCount ? (
          <button type="button" className="link-btn usage-toggle" onClick={() => setShowEmpty(!showEmpty)}>
            {showEmpty ? "한도 없는 항목 숨기기" : `한도 없는 항목 ${hiddenCount}개 보기`}
          </button>
        ) : null}
      </h2>
      {!hosts ? <p className="muted">불러오는 중…</p> : hosts.length ? view.merge ? (
          <AccountTable hosts={hosts} now={now} showEmpty={showEmpty} at={() => at} />
        ) : (
          <UsageTable hosts={hosts} now={now} showEmpty={showEmpty} at={() => at} />
        ) : <p className="muted">연결된 호스트 없음</p>}

      <h2 className="usage-section">내부 사용량</h2>
      {!local.hosts ? (
        <p className="muted">불러오는 중…</p>
      ) : local.hosts.length ? (
        view.merge ? (
          <AccountTable hosts={local.hosts} now={now} showEmpty local at={(h) => ((h as LocalHost).at ? Date.parse((h as LocalHost).at!) : null)} />
        ) : (
          <UsageTable hosts={local.hosts} now={now} showEmpty local at={(h) => ((h as LocalHost).at ? Date.parse((h as LocalHost).at!) : null)} />
        )
      ) : (
        <p className="muted">연결된 호스트 없음</p>
      )}
      <p className="muted small usage-note">
        Paseo 기본 지원: 각 호스트의 Paseo가 로그인된 계정으로 물어 온 한도(2분마다). 내부 사용량: Paseo가 지원하지 않는 Kiro(월간 크레딧), OpenCode(토큰, 한도 없음), Codex 계정 풀(codex-multi-auth, 계정마다)을 허브가 30분마다 각 호스트에서 CLI로 읽어 둔 값입니다.
      </p>
    </div>
  );
}
