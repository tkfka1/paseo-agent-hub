import { useEffect, useState } from "react";

export type View = "groups" | "workspaces";
export type AgentRef = { hostId: string; agentId: string };

/**
 * Minimal hash router.
 *   #/                       my groups
 *   #/workspaces             workspaces
 *   #/...?open=<host>/<agent>,<host>/<agent>  the list with those agents open on the right
 *   #/agent/<host>/<agent>   one agent on its own page
 *   #/hosts, #/new
 */
export type Route =
  | { page: "dashboard"; view: View; open: AgentRef[] }
  | { page: "hosts" }
  | { page: "new" }
  | { page: "usage" }
  | { page: "settings" }
  | { page: "agent"; hostId: string; agentId: string };

function parse(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "hosts") return { page: "hosts" };
  if (parts[0] === "new") return { page: "new" };
  if (parts[0] === "usage") return { page: "usage" };
  if (parts[0] === "settings") return { page: "settings" };
  if (parts[0] === "agent" && parts[1] && parts[2]) return { page: "agent", hostId: parts[1], agentId: parts[2] };
  const open = (new URLSearchParams(query).get("open") ?? "")
    .split(",")
    .map((pair) => pair.split("/").map(decodeURIComponent))
    .filter(([hostId, agentId]) => hostId && agentId)
    .map(([hostId, agentId]) => ({ hostId, agentId }));
  return { page: "dashboard", view: parts[0] === "workspaces" ? "workspaces" : "groups", open };
}

export function href(route: Route | { page: "dashboard"; view?: View; open?: AgentRef[] }): string {
  switch (route.page) {
    case "hosts":
      return "#/hosts";
    case "new":
      return "#/new";
    case "usage":
      return "#/usage";
    case "settings":
      return "#/settings";
    case "agent":
      return `#/agent/${encodeURIComponent(route.hostId)}/${encodeURIComponent(route.agentId)}`;
    default: {
      const base = route.view === "workspaces" ? "#/workspaces" : "#/";
      const open = route.open ?? [];
      if (!open.length) return base;
      return `${base}?open=${open.map((r) => `${encodeURIComponent(r.hostId)}/${encodeURIComponent(r.agentId)}`).join(",")}`;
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

const LIST_KEY = "agent-hub:last-list";
/** Remembers which list view (groups or workspaces, with its query) the user came from. */
export function rememberList(hash: string): void {
  sessionStorage.setItem(LIST_KEY, hash.replace(/[?&]open=[^&]*/, "").replace(/\?$/, "") || "#/");
}
/**
 * Where "←" on an agent page goes. On a phone that is just the list; on wider screens the list
 * with this agent still open beside it.
 */
export function backHref(ref: AgentRef): string {
  const list = sessionStorage.getItem(LIST_KEY) ?? "#/";
  if (matchMedia(COMPACT_QUERY).matches) return list;
  const view = list.startsWith("#/workspaces") ? "workspaces" : "groups";
  return href({ page: "dashboard", view, open: [ref] });
}

export const MAX_PANES = 6;
const same = (a: AgentRef, b: AgentRef) => a.hostId === b.hostId && a.agentId === b.agentId;

/**
 * Opens an agent on the right (phones: its own page). Already-open agents stay where they are.
 * "replace" swaps the last pane (a click); "add" opens one more pane (a drag, or next to `after`).
 */
export function agentHref(ref: AgentRef, after?: AgentRef, mode: "add" | "replace" = "add"): string {
  const current = parse(location.hash);
  if (typeof matchMedia !== "undefined" && matchMedia(COMPACT_QUERY).matches) return href({ page: "agent", ...ref });
  const view = current.page === "dashboard" ? current.view : "groups";
  const open = current.page === "dashboard" ? [...current.open] : [];
  if (!open.some((r) => same(r, ref)) && mode === "replace" && open.length) {
    open[open.length - 1] = ref;
  } else if (!open.some((r) => same(r, ref))) {
    const at = after ? open.findIndex((r) => same(r, after)) : -1;
    if (at >= 0) open.splice(at + 1, 0, ref);
    else open.push(ref);
    while (open.length > MAX_PANES) open.shift();
  }
  return href({ page: "dashboard", view, open });
}

export function closePaneHref(ref: AgentRef): string {
  const current = parse(location.hash);
  if (current.page !== "dashboard") return href({ page: "dashboard" });
  return href({ page: "dashboard", view: current.view, open: current.open.filter((r) => !same(r, ref)) });
}

export function isOpen(ref: AgentRef): boolean {
  const current = parse(location.hash);
  return current.page === "dashboard" && current.open.some((r) => same(r, ref));
}

/** Moves an open pane to position `to` (0 = leftmost). */
export function movePaneHref(ref: AgentRef, to: number): string {
  const current = parse(location.hash);
  if (current.page !== "dashboard") return location.hash;
  const open = current.open.filter((r) => !same(r, ref));
  open.splice(Math.max(0, Math.min(to, open.length)), 0, ref);
  return href({ page: "dashboard", view: current.view, open });
}
