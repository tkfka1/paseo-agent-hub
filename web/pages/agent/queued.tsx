import { useRef, useState } from "react";
import { api } from "../../api";
import { useMenuKeys } from "../../a11y";
import { type Agent } from "../../types";

/** Messages Paseo holds until the running turn ends: edit, delete, or send one right away. */
export function QueuedMessages({ agent }: { agent: Agent }) {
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

export function QueuedItem({ agent, item, index, running }: { agent: Agent; item: { id: string; text: string; images?: number }; index: number; running: boolean }) {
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
  // Unchanged text just closes the editor.
  const save = () => (text === item.text ? setEditing(false) : act(() => api.editQueued(agent.hostId, agent.id, item.id, text).then(() => setEditing(false))));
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
            // Like the message box: Enter saves, Shift+Enter is a new line (on touch keyboards Enter is a new line; 저장 saves).
            if (e.key === "Enter" && !e.nativeEvent.isComposing && (e.metaKey || e.ctrlKey || (!e.shiftKey && !matchMedia("(pointer: coarse)").matches))) (e.preventDefault(), save());
          }}
        />
        <div className="queued-actions">
          <button type="button" className="button small" disabled={busy} onClick={() => (setEditing(false), setText(item.text))}>
            취소
          </button>
          <button
            type="button"
            className="button small primary"
            disabled={busy || !text.trim()}
            onClick={() => save()}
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
        <div className="bubble">
          {item.images ? <span className="queued-images">🖼 사진 {item.images}장</span> : null}
          {item.text}
        </div>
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
