import { useEffect, useState } from "react";
import { ImageSource } from "./AgentImage";
import { api, type Subagent } from "../api";
import { Modal } from "./Modal";
import { useNow } from "../hooks";
import { formatAgo, type Agent } from "../types";
import { AgentCtx, TimelineRow, WorkGroup, appendItem, groupWork, type Row } from "../pages/agent/timeline";

const STATUS: Record<Subagent["status"], string> = { running: "실행 중", completed: "끝남", failed: "실패", canceled: "취소됨" };

/** The agent's subagents, kept current: every few seconds while one is running, otherwise when the agent changes. */
export function useSubagents(agent: Agent): Subagent[] {
  const [list, setList] = useState<Subagent[]>([]);
  const [running, setRunning] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .subagents(agent.hostId, agent.id)
        .then((r) => {
          if (!alive) return;
          setList(r.subagents);
          setRunning(r.subagents.some((s) => s.status === "running"));
        })
        .catch(() => {});
    void load();
    const timer = agent.status === "running" || running ? setInterval(() => void load(), 5000) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [agent.hostId, agent.id, agent.status, agent.updatedAt, running]);
  return list;
}

const titleOf = (s: Subagent) => s.title || s.description || s.subtitle || "하위 에이전트";

/** A subagent's conversation, read-only. */
function SubagentChat({ agent, sub }: { agent: Agent; sub: Subagent }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [current, setCurrent] = useState(sub);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const [page, all] = await Promise.all([api.subagentTimeline(agent.hostId, agent.id, sub.id), api.subagents(agent.hostId, agent.id)]);
        if (!alive) return;
        let next: Row[] = [];
        for (const e of page.entries) next = appendItem(next, e.item, e.timestamp, `${sub.id}:${e.seq}`);
        setRows(next);
        setError(page.error);
        const me = all.subagents.find((s) => s.id === sub.id);
        if (me) setCurrent(me);
      } catch (e) {
        if (alive) setError((e as Error).message);
      }
    };
    void load();
    const timer = setInterval(() => void (current.status === "running" ? load() : null), 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [agent.hostId, agent.id, sub.id, current.status]);
  return (
    <AgentCtx.Provider value={{ hostId: agent.hostId, agentId: agent.id }}>
    <ImageSource.Provider value={agent.cwd ? { hostId: agent.hostId, agentId: agent.id, cwd: agent.cwd } : null}>
      <div className="subagent-chat">
        {error ? <p className="error small">{error}</p> : null}
        {rows === null && !error ? <p className="muted small">불러오는 중…</p> : null}
        {rows?.length === 0 ? <p className="muted small">아직 대화가 없습니다.</p> : null}
        {rows
          ? groupWork(rows).map((block, i, all) =>
              block.kind === "one" ? <TimelineRow key={block.row.key} item={block.row.item} /> : <WorkGroup key={block.rows[0].key} rows={block.rows} live={current.status === "running" && i === all.length - 1} />,
            )
          : null}
      </div>
    </ImageSource.Provider>
    </AgentCtx.Provider>
  );
}

/** Header chip beside 자동 허용: shows when the agent has subagents; opens the list and each one's conversation. */
export function SubagentsChip({ agent }: { agent: Agent }) {
  const list = useSubagents(agent);
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  if (!list.length) return null;
  const running = list.filter((s) => s.status === "running").length;
  const sub = list.find((s) => s.id === picked) ?? null;
  return (
    <>
      <button type="button" className={`mode-chip subagents-chip ${running ? "on" : ""}`} aria-label={`하위 에이전트 ${list.length}개`} title={`하위 에이전트 ${list.length}개${running ? `, ${running}개 실행 중` : ""}`} onClick={() => setOpen(true)}>
        <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="5" r="2.5" />
          <circle cx="6" cy="19" r="2.5" />
          <circle cx="18" cy="19" r="2.5" />
          <path d="M12 7.5v4M12 11.5H6v5M12 11.5h6v5" />
        </svg>
        <span className="subagents-text">하위 {list.length}</span>
        {running ? <i className="dot running" aria-hidden="true" /> : null}
      </button>
      {open ? (
        <Modal label="하위 에이전트" onClose={() => (setOpen(false), setPicked(null))}>
          <div className="palette subagents-panel">
          <div className="subagents-head">
            {sub ? (
              <button type="button" className="button small" onClick={() => setPicked(null)}>
                ← 목록
              </button>
            ) : null}
            <strong>{sub ? titleOf(sub) : `하위 에이전트 ${list.length}개`}</strong>
            <span className="spacer" />
            <button type="button" className="button small" onClick={() => (setOpen(false), setPicked(null))}>
              닫기
            </button>
          </div>
          {sub ? (
            <SubagentChat agent={agent} sub={sub} />
          ) : (
            <ul className="subagents-list">
              {list.map((s) => (
                <li key={s.id}>
                  <button type="button" className="subagent-item" style={{ paddingLeft: s.parentSubagentId ? 22 : undefined }} onClick={() => setPicked(s.id)}>
                    <i className={`dot ${s.status === "running" ? "running" : s.status === "failed" ? "error" : "idle"}`} aria-hidden="true" />
                    <span className="subagent-text">
                      <strong>{titleOf(s)}</strong>
                      {s.description && s.description !== s.title ? <span className="muted small">{s.description}</span> : null}
                    </span>
                    <span className="muted small subagent-meta">
                      {STATUS[s.status]} · {formatAgo(s.updatedAt, now)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
