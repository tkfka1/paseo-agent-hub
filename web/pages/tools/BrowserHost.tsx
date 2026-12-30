import { useEffect, useState } from "react";
import { api, type BrowserHostView } from "../../api";

/** The hub's own headless browser: whether it is on, and how many tabs agents have open in it. */
export function BrowserHostLine() {
  const [view, setView] = useState<BrowserHostView | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => void api.browserHost().then((v) => live && setView(v)).catch(() => undefined);
    load();
    const timer = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  if (!view) return null;
  const on = view.enabled && !view.problem;
  return (
    <div className="browser-host muted small" data-browser-host={on ? "on" : "off"}>
      <strong>허브 브라우저</strong>{" "}
      {on ? (
        <>
          켜짐{view.mode === "remote" ? " (별도 브라우저 서버)" : ""} · 연결된 호스트 {view.hosts}곳 · 열린 탭 {view.tabs}개{view.allowPrivate ? " · 내부 주소 허용" : ""}
        </>
      ) : (
        view.problem ?? "꺼져 있습니다"
      )}
      <span className="muted small"> · 에이전트가 이 브라우저를 쓰면 호스트 목록에 “agent-hub (헤드리스)”로 보입니다.</span>
    </div>
  );
}
