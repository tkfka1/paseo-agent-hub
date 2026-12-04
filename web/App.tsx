import { useEffect, useState } from "react";
import { api } from "./api";
import { live, useLive } from "./live";
import { AgentPage } from "./pages/AgentPage";
import { Dashboard } from "./pages/Dashboard";
import { Hosts } from "./pages/Hosts";
import { Login } from "./pages/Login";
import { NewAgent } from "./pages/NewAgent";
import { href, useRoute } from "./router";
import { bucketOf } from "./types";

type AuthState = "checking" | "in" | "out";

export function App() {
  const [auth, setAuth] = useState<AuthState>("checking");

  useEffect(() => {
    api
      .session()
      .then((s) => setAuth(s.authenticated ? "in" : "out"))
      .catch(() => setAuth("out"));
    const onLoggedOut = () => setAuth("out");
    window.addEventListener("agent-hub:logged-out", onLoggedOut);
    return () => window.removeEventListener("agent-hub:logged-out", onLoggedOut);
  }, []);

  useEffect(() => {
    if (auth === "in") live.start();
    else live.stop();
  }, [auth]);

  if (auth === "checking") return <div className="app" />;
  if (auth === "out") return <Login onLogin={() => setAuth("in")} />;
  return <Shell onLogout={() => void api.logout().finally(() => setAuth("out"))} />;
}

function Shell({ onLogout }: { onLogout: () => void }) {
  const route = useRoute();
  const { connected, agents, hosts } = useLive();

  const attention = agents.filter((a) => bucketOf(a) === "attention").length;
  useEffect(() => {
    document.title = attention ? `(${attention}) 에이전트 허브` : "에이전트 허브";
  }, [attention]);

  const offline = hosts.filter((h) => h.enabled && h.status !== "online").length;

  return (
    <div className="app">
      <nav className="topbar">
        <a className="brand" href={href({ page: "dashboard" })}>
          에이전트 허브
        </a>
        <a className={route.page === "dashboard" || route.page === "agent" ? "active" : ""} href={href({ page: "dashboard" })}>
          에이전트{attention ? <span className="badge">{attention}</span> : null}
        </a>
        <a className={route.page === "hosts" ? "active" : ""} href={href({ page: "hosts" })}>
          호스트{offline ? <span className="badge warn">{offline}</span> : null}
        </a>
        <span className="spacer" />
        <span className={`conn ${connected ? "on" : "off"}`}>{connected ? "실시간" : "재연결 중"}</span>
        <button className="link logout" onClick={onLogout}>
          로그아웃
        </button>
      </nav>
      <main>
        {route.page === "dashboard" ? <Dashboard /> : null}
        {route.page === "hosts" ? <Hosts /> : null}
        {route.page === "new" ? <NewAgent /> : null}
        {route.page === "agent" ? <AgentPage key={`${route.hostId}:${route.agentId}`} hostId={route.hostId} agentId={route.agentId} /> : null}
      </main>
    </div>
  );
}
