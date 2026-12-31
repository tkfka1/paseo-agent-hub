import { useEffect, useState } from "react";
import { api } from "../api";
import { refreshBrowser, useHubBrowser } from "../browserState";
import { TabViewer } from "./BrowserView";
import { PaneIcon } from "./PaneIcon";

/**
 * The hub browser beside a chat, like the terminal: the tabs this agent opened (and others in its
 * workspace), the one picked shown live, and a new tab the agent can then use.
 */
export function BrowserPanel({ hostId, agentId, workspaceId, onClose, bare = false }: { hostId: string; agentId: string; workspaceId: string | null; onClose?: () => void; bare?: boolean }) {
  const { tabs: all, on, host } = useHubBrowser(true);
  const tabs = all.filter((t) => t.hostId === hostId && (t.agentId === agentId || (!!workspaceId && t.workspaceId === workspaceId)));
  const [picked, setPicked] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The newest tab is shown until another is picked; a closed one falls back to the next.
  const tab = tabs.find((t) => t.browserId === picked) ?? tabs[0] ?? null;
  useEffect(() => {
    if (picked && !tabs.some((t) => t.browserId === picked)) setPicked(null);
  }, [tabs, picked]);

  const open = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.browserOpenTab(hostId, agentId, url.trim() || undefined);
      setUrl("");
      await refreshBrowser();
      setPicked(r.browserId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="files-panel browser-side" data-browser-panel>
      {bare ? null : (
      <div className="files-head">
        <PaneIcon name="globe" />
        <strong className="file-title">브라우저</strong>
        <span className="muted small browser-side-count">{on ? `탭 ${tabs.length}개` : ""}</span>
        <span className="spacer" />
        {onClose ? (
          <button type="button" className="pane-icon" title="브라우저 닫기" aria-label="브라우저 닫기" onClick={onClose}>
            <PaneIcon name="close" />
          </button>
        ) : null}
      </div>
      )}
      <div className="browser-side-body">
        {!host ? <p className="muted small">불러오는 중…</p> : null}
        {host && !on ? <p className="muted small">허브 브라우저가 꺼져 있습니다. {host.problem}</p> : null}
        {on ? (
          <>
            {tabs.length > 1 ? (
              <div className="terminal-tabs browser-side-tabs" role="tablist">
                {tabs.map((t) => (
                  <button
                    key={t.browserId}
                    type="button"
                    role="tab"
                    aria-selected={t.browserId === tab?.browserId}
                    className={`chip ${t.browserId === tab?.browserId ? "on" : ""}`}
                    title={t.url}
                    onClick={() => setPicked(t.browserId)}
                  >
                    {t.title || t.url || "빈 탭"}
                  </button>
                ))}
              </div>
            ) : null}
            {tab ? (
              <TabViewer key={tab.browserId} tab={tab} showAgent={false} onClosed={() => (setPicked(null), void refreshBrowser())} />
            ) : (
              <p className="muted small">
                이 에이전트가 연 탭이 없습니다. 에이전트에게 “브라우저로 ○○ 열어 줘”라고 하거나, 아래에서 직접 열면 에이전트도 이 탭을 씁니다.
              </p>
            )}
            <form
              className="browser-bar"
              onSubmit={(e) => {
                e.preventDefault();
                void open();
              }}
            >
              <span className="browser-url">
                <input value={url} aria-label="새 탭 주소" placeholder="새 탭 주소 (비우면 빈 탭)" inputMode="url" onChange={(e) => setUrl(e.target.value)} />
              </span>
              <button type="submit" className="button small" disabled={busy}>
                {busy ? "여는 중…" : "새 탭"}
              </button>
            </form>
            {error ? <div className="error small">{error}</div> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** The 🌐 button's number: tabs this agent has open in the hub browser. */
export function useAgentTabCount(hostId: string, agentId: string, workspaceId: string | null): { on: boolean; count: number } {
  const { tabs, on } = useHubBrowser(false);
  return { on, count: tabs.filter((t) => t.hostId === hostId && (t.agentId === agentId || (!!workspaceId && t.workspaceId === workspaceId))).length };
}
