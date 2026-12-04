import { useEffect, useState } from "react";

export type View = "groups" | "workspaces";
export type AgentRef = { hostId: string; agentId: string };

/**
 * Minimal hash router.
 *   #/                       my groups
 *   #/workspaces             workspaces
 *   #/...?open=<host>/<agent> the same list with that agent open in the right pane
 *   #/agent/<host>/<agent>   one agent on its own page
 *   #/hosts, #/new
 */
export type Route =
  | { page: "dashboard"; view: View; open: AgentRef | null }
  | { page: "hosts" }
  | { page: "new" }
  | { page: "agent"; hostId: string; agentId: string };

function parse(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "hosts") return { page: "hosts" };
  if (parts[0] === "new") return { page: "new" };
  if (parts[0] === "agent" && parts[1] && parts[2]) return { page: "agent", hostId: parts[1], agentId: parts[2] };
  const openParam = new URLSearchParams(query).get("open");
  const [hostId, agentId] = openParam ? openParam.split("/") : [];
  return {
    page: "dashboard",
    view: parts[0] === "workspaces" ? "workspaces" : "groups",
    open: hostId && agentId ? { hostId, agentId } : null,
  };
}

export function href(route: Route | { page: "dashboard"; view?: View; open?: AgentRef | null }): string {
  switch (route.page) {
    case "hosts":
      return "#/hosts";
    case "new":
      return "#/new";
    case "agent":
      return `#/agent/${encodeURIComponent(route.hostId)}/${encodeURIComponent(route.agentId)}`;
    default: {
      const base = route.view === "workspaces" ? "#/workspaces" : "#/";
      return route.open ? `${base}?open=${encodeURIComponent(route.open.hostId)}/${encodeURIComponent(route.open.agentId)}` : base;
    }
  }
}

export function navigate(route: Parameters<typeof href>[0]): void {
  location.hash = href(route);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parse(location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

/** Below 900px there is no right pane; agents open on their own page. */
export const COMPACT_QUERY = "(max-width: 899.98px)";

/** Opens an agent: in the right pane on wide screens, on its own page on phones. */
export function agentHref(ref: AgentRef): string {
  const current = parse(location.hash);
  if (typeof matchMedia !== "undefined" && matchMedia(COMPACT_QUERY).matches) return href({ page: "agent", ...ref });
  return href({ page: "dashboard", view: current.page === "dashboard" ? current.view : "groups", open: ref });
}

export function currentOpen(): AgentRef | null {
  const current = parse(location.hash);
  return current.page === "dashboard" ? current.open : null;
}
