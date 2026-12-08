import { useEffect, useState } from "react";
import { api } from "./api";
import { Modal } from "./components/Modal";
import type { Terminal } from "./types";

/**
 * Terminals live on the host per workspace and keep running when their pane closes. This keeps a
 * shared, lightly refreshed list per workspace, for the count on the terminal button and for the
 * "터미널도 끌까요?" question when a terminal pane is closed.
 */
const lists = new Map<string, Terminal[]>();
const listeners = new Map<string, Set<(t: Terminal[]) => void>>();
const key = (hostId: string, workspaceId: string) => `${hostId}:${workspaceId}`;

export async function refreshTerminals(hostId: string, workspaceId: string): Promise<Terminal[]> {
  const list = await api.terminals(hostId, workspaceId).catch(() => lists.get(key(hostId, workspaceId)) ?? []);
  lists.set(key(hostId, workspaceId), list);
  listeners.get(key(hostId, workspaceId))?.forEach((l) => l(list));
  return list;
}

export function useTerminals(hostId: string, workspaceId: string | null | undefined): Terminal[] {
  const k = workspaceId ? key(hostId, workspaceId) : "";
  const [list, setList] = useState<Terminal[]>(() => (k ? (lists.get(k) ?? []) : []));
  useEffect(() => {
    if (!workspaceId) return setList([]);
    let set = listeners.get(k);
    if (!set) listeners.set(k, (set = new Set()));
    set.add(setList);
    setList(lists.get(k) ?? []);
    void refreshTerminals(hostId, workspaceId);
    const t = setInterval(() => void refreshTerminals(hostId, workspaceId), 30_000);
    return () => {
      clearInterval(t);
      set!.delete(setList);
    };
  }, [hostId, workspaceId, k]);
  return list;
}

/**
 * Closing a terminal pane: with terminals still running on the host, ask whether to stop them too.
 * `ask()` either closes right away (nothing running) or shows the question; render `dialog`.
 */
export function useCloseTerminal(hostId: string, workspaceId: string | null | undefined, close: () => void) {
  const [asking, setAsking] = useState<Terminal[] | null>(null);
  const [busy, setBusy] = useState(false);
  const ask = async () => {
    if (!workspaceId) return close();
    const list = await refreshTerminals(hostId, workspaceId);
    if (!list.length) return close();
    setAsking(list);
  };
  const dialog = asking ? (
    <Modal onClose={() => setAsking(null)} label="터미널도 끌까요?">
      <div className="palette help term-close-dialog">
      <h2>터미널도 끌까요?</h2>
      <p className="muted small">
        이 워크스페이스에 켜진 터미널이 {asking.length}개 있습니다 ({asking.map((t, i) => t.name || `터미널 ${i + 1}`).join(", ")}). 화면만 닫으면 호스트에서 계속 돌고, 터미널 버튼으로 다시 열어 이어서 볼 수 있습니다.
      </p>
      <div className="term-close-actions">
        <button
          type="button"
          className="button danger"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void Promise.all(asking.map((t) => api.killTerminal(hostId, t.id).catch(() => {})))
              .then(() => (workspaceId ? refreshTerminals(hostId, workspaceId) : undefined))
              .finally(() => {
                setBusy(false);
                setAsking(null);
                close();
              });
          }}
        >
          {busy ? "끄는 중…" : asking.length > 1 ? `${asking.length}개 모두 끄기` : "터미널도 끄기"}
        </button>
        <button type="button" className="button" disabled={busy} onClick={() => (setAsking(null), close())}>
          화면만 닫기
        </button>
        <button type="button" className="link-btn" disabled={busy} onClick={() => setAsking(null)}>
          취소
        </button>
      </div>
      </div>
    </Modal>
  ) : null;
  return { ask, dialog };
}

/** Small count on the terminal button when terminals are running in the workspace. */
export function TerminalCount({ hostId, workspaceId }: { hostId: string; workspaceId: string | null | undefined }) {
  const n = useTerminals(hostId, workspaceId).length;
  return n ? (
    <span className="term-count" aria-label={`켜진 터미널 ${n}개`} title={`켜진 터미널 ${n}개`}>
      {n}
    </span>
  ) : null;
}
