import { useEffect, useState } from "react";
import { decode, encode, insertBeside, normalize, removeAt, resize, type LayoutNode, type Zone } from "./layout";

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
  | { page: "dashboard"; view: View; open: AgentRef[]; layout: LayoutNode }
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
  const layout = normalize(decode(new URLSearchParams(query).get("layout")), open.length);
  return { page: "dashboard", view: parts[0] === "workspaces" ? "workspaces" : "groups", open, layout };
}

export function href(route: Route | { page: "dashboard"; view?: View; open?: AgentRef[]; layout?: LayoutNode | null }): string {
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
      const list = open.map((r) => `${encodeURIComponent(r.hostId)}/${encodeURIComponent(r.agentId)}`).join(",");
      // The automatic layout is the default, so only a hand-made one goes into the URL.
      const layout = route.layout ? normalize(route.layout, open.length) : null;
      const custom = layout && encode(layout) !== encode(normalize(null, open.length)) ? `&layout=${encode(layout)}` : "";
      return `${base}?open=${list}${custom}`;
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
  sessionStorage.setItem(LIST_KEY, hash.replace(/[?&](open|layout)=[^&]*/g, "").replace(/\?$/, "") || "#/");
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
  let layout: LayoutNode | null = current.page === "dashboard" && open.length ? current.layout : null;
  if (!open.some((r) => same(r, ref)) && mode === "replace" && open.length) {
    open[open.length - 1] = ref;
  } else if (!open.some((r) => same(r, ref))) {
    const at = after ? open.findIndex((r) => same(r, after)) : -1;
    open.push(ref);
    if (layout && at >= 0) layout = insertBeside(layout, at, open.length - 1, "right");
    while (open.length > MAX_PANES) {
      open.shift();
      layout = layout ? removeAt(layout, 0) : null;
    }
  }
  return href({ page: "dashboard", view, open, layout });
}

export function closePaneHref(ref: AgentRef): string {
  const current = parse(location.hash);
  if (current.page !== "dashboard") return href({ page: "dashboard" });
  const at = current.open.findIndex((r) => same(r, ref));
  if (at < 0) return location.hash;
  return href({
    page: "dashboard",
    view: current.view,
    open: current.open.filter((_, i) => i !== at),
    layout: removeAt(current.layout, at),
  });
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

/**
 * Drops `ref` on an open pane. On an edge the target splits that way and `ref` takes the new half;
 * in the center `ref` takes the target's place (two open panes trade places).
 */
export function dropHref(ref: AgentRef, target: AgentRef, zone: Zone): string {
  const current = parse(location.hash);
  if (current.page !== "dashboard") return location.hash;
  let open = [...current.open];
  let layout: LayoutNode | null = current.layout;
  const from = open.findIndex((r) => same(r, ref));
  let to = open.findIndex((r) => same(r, target));
  if (to < 0 || from === to) return location.hash;
  if (zone === "center") {
    if (from >= 0) [open[from], open[to]] = [open[to], open[from]];
    else open[to] = ref;
    return href({ page: "dashboard", view: current.view, open, layout });
  }
  if (from >= 0) {
    open = open.filter((_, i) => i !== from);
    layout = layout ? removeAt(layout, from) : null;
    if (from < to) to -= 1;
  } else if (open.length >= MAX_PANES) {
    // Make room by closing the oldest pane that is not the target.
    const drop = to === 0 ? 1 : 0;
    open = open.filter((_, i) => i !== drop);
    layout = layout ? removeAt(layout, drop) : null;
    if (drop < to) to -= 1;
  }
  open.push(ref);
  layout = insertBeside(normalize(layout, open.length - 1), to, open.length - 1, zone);
  return href({ page: "dashboard", view: current.view, open, layout });
}

/** Stores new sizes for the split at `path` (child indexes from the root). */
export function resizeHref(path: number[], sizes: number[]): string {
  const current = parse(location.hash);
  if (current.page !== "dashboard") return location.hash;
  return href({ page: "dashboard", view: current.view, open: current.open, layout: resize(current.layout, path, sizes) });
}

export function currentLayout(): { open: AgentRef[]; layout: LayoutNode } | null {
  const current = parse(location.hash);
  return current.page === "dashboard" ? { open: current.open, layout: current.layout } : null;
}

/** "Open agents in a new tab" (setting): read straight from storage so plain handlers can use it. */
export function opensInTab(): boolean {
  try {
    return JSON.parse(localStorage.getItem("agent-hub:prefs") ?? "{}").openAgentIn === "tab";
  } catch {
    return false;
  }
}

/** Opens an agent the way the user chose: the right pane, or its own page in a new tab. */
export function openAgent(ref: AgentRef, mode: "add" | "replace" = "replace"): void {
  if (opensInTab()) window.open(`${location.pathname}${href({ page: "agent", ...ref })}`, "_blank", "noopener");
  else location.hash = agentHref(ref, undefined, mode);
}
