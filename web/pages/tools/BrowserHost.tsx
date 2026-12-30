import { useEffect, useState } from "react";
import { TabViewer } from "../../components/BrowserView";
import { refreshBrowser, useHubBrowser } from "../../browserState";

function ago(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return s < 60 ? "방금" : s < 3600 ? `${Math.round(s / 60)}분 전` : `${Math.round(s / 3600)}시간 전`;
}

/** The hub's own headless browser: on or off, the tabs agents opened, and a live view of one to watch or use by hand. */
export function BrowserHostLine({ open: openAtStart = false }: { open?: boolean }) {
  const [open, setOpen] = useState(openAtStart);
  const [picked, setPicked] = useState<string | null>(null);
  const { host: view, tabs, on } = useHubBrowser(open);
  useEffect(() => {
    if (picked && !tabs.some((t) => t.browserId === picked)) setPicked(null);
  }, [tabs, picked]);

  if (!view) return null;
  const status = on ? (
    <>
      켜짐{view.mode === "remote" ? " (별도 브라우저 서버)" : ""} · 연결된 호스트 {view.hosts}곳 · 열린 탭 {view.tabs}개{view.allowPrivate ? " · 내부 주소 허용" : ""}
    </>
  ) : (
    view.problem ?? "꺼져 있습니다"
  );
  if (!on)
    return (
      <div className="browser-host muted small" data-browser-host="off">
        <strong>허브 브라우저</strong> {status}
      </div>
    );
  const tab = tabs.find((t) => t.browserId === picked) ?? null;
  return (
    <details className="browser-host browser-panel" data-browser-host="on" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <strong>허브 브라우저</strong> <span className="muted small">{status}</span>
      </summary>
      <div className="plugins-body">
        <p className="muted small browser-help">
          에이전트가 브라우저 도구를 쓰면 “agent-hub (헤드리스)”로 페이지가 열립니다. 에이전트 대화창의 🌐 버튼으로 그 에이전트의 탭을 바로 볼 수 있고, 여기서는 모든 탭을 봅니다. 에이전트를 보관하면 그 에이전트의 탭은 닫히고, 30분 동안 안 쓴 탭도 닫힙니다.
        </p>
        {!tabs.length ? <div className="muted small">열린 탭이 없습니다.</div> : null}
        <div className="browser-tabs" role="list">
          {tabs.map((t) => (
            <button
              key={t.browserId}
              type="button"
              role="listitem"
              className={`browser-tab ${t.browserId === picked ? "on" : ""}`}
              aria-pressed={t.browserId === picked}
              onClick={() => setPicked(t.browserId === picked ? null : t.browserId)}
            >
              <strong>{t.title || t.url || "빈 탭"}</strong>
              <span className="muted small">
                {t.url} · {t.agentTitle ?? "에이전트 없음"}
                {t.hostLabel ? ` · ${t.hostLabel}` : ""} · {ago(t.usedAt)}
              </span>
            </button>
          ))}
        </div>
        {tab ? <TabViewer key={tab.browserId} tab={tab} onClosed={() => (setPicked(null), void refreshBrowser())} /> : null}
      </div>
    </details>
  );
}

