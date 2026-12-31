import { useEffect, useState } from "react";
import { decode, encode, insertBeside, normalize, removeAt, resize, type LayoutNode, type Zone } from "./layout";

export type View = "groups" | "workspaces";
/** A pane: an agent's chat, or its files or terminal (`tool`) as a pane of its own. */
export type PaneTool = "files" | "term" | "browser";
export type AgentRef = { hostId: string; agentId: string; tool?: PaneTool };
const TOOLS: PaneTool[] = ["files", "term", "browser"];

/**
 * Minimal hash router.
 *   #/                       my groups
 *   #/workspaces             workspaces
 *   #/...?open=<host>/<agent>,<host>/<agent>  the list with those agents open on the right
 *                            (<host>/<agent>/files, /term or /browser: that agent's files, terminal or hub browser as a pane)
 *   #/agent/<host>/<agent>   one agent on its own page
 *   #/hosts, #/new
 */
export type Route =
  | { page: "dashboard"; view: View; open: AgentRef[]; layout: LayoutNode }
  | { page: "hosts" }
  | { page: "new" }
  | { page: "usage" }
  | { page: "tools"; focus?: string }
  | { page: "settings" }
  | { page: "patchnotes" }
  | { page: "favorites" }
  | { page: "notes"; id: string | null }
  | { page: "ideas"; id: string | null }
  | { page: "wiki"; slug: string | null; edit?: boolean }
  | { page: "agent"; hostId: string; agentId: string };

function parse(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  if (parts[0] === "hosts") return { page: "hosts" };
  if (parts[0] === "new") return { page: "new" };
  if (parts[0] === "usage") return { page: "usage" };
  if (parts[0] === "tools") return parts[1] ? { page: "tools", focus: parts[1] } : { page: "tools" };
  if (parts[0] === "settings") return { page: "settings" };
  if (parts[0] === "patchnotes") return { page: "patchnotes" };
  if (parts[0] === "favorites") return { page: "favorites" };
  if (parts[0] === "notes") return { page: "notes", id: parts[1] ?? null };
  if (parts[0] === "ideas") return { page: "ideas", id: parts[1] ?? null };
  if (parts[0] === "wiki") return { page: "wiki", slug: parts[1] ?? null, edit: parts[2] === "edit" };
  if (parts[0] === "agent" && parts[1] && parts[2]) return { page: "agent", hostId: parts[1], agentId: parts[2] };
  const open = (new URLSearchParams(query).get("open") ?? "")
    .split(",")
    .map((pair) => pair.split("/").map(decodeURIComponent))
    .filter(([hostId, agentId]) => hostId && agentId)
    .map(([hostId, agentId, tool]) => (TOOLS.includes(tool as PaneTool) ? { hostId, agentId, tool: tool as PaneTool } : { hostId, agentId }));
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
    case "tools":
      return route.focus ? `#/tools/${encodeURIComponent(route.focus)}` : "#/tools";
    case "settings":
      return "#/settings";
    case "patchnotes":
      return "#/patchnotes";
    case "favorites":
      return "#/favorites";
    case "notes":
      return route.id ? `#/notes/${encodeURIComponent(route.id)}` : "#/notes";
    case "ideas":
      return route.id ? `#/ideas/${encodeURIComponent(route.id)}` : "#/ideas";
    case "wiki":
      return route.slug ? `#/wiki/${encodeURIComponent(route.slug)}${route.edit ? "/edit" : ""}` : "#/wiki";
    case "agent":
      return `#/agent/${encodeURIComponent(route.hostId)}/${encodeURIComponent(route.agentId)}`;
    default: {
      const base = route.view === "workspaces" ? "#/workspaces" : "#/";
      const open = route.open ?? [];
      if (!open.length) return base;
      const list = open.map((r) => `${encodeURIComponent(r.hostId)}/${encodeURIComponent(r.agentId)}${r.tool ? `/${r.tool}` : ""}`).join(",");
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

const MAX_PANES = 6;
const same = (a: AgentRef, b: AgentRef) => a.hostId === b.hostId && a.agentId === b.agentId && (a.tool ?? null) === (b.tool ?? null);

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
  // A click swaps the last chat pane; files and terminal panes stay.
  const lastChat = open.map((r) => !r.tool).lastIndexOf(true);
  if (!open.some((r) => same(r, ref)) && mode === "replace" && lastChat >= 0) {
    open[lastChat] = ref;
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
  if (!current.open.some((r) => same(r, ref))) return location.hash;
  // Closing a chat also closes that agent's files and terminal panes.
  const gone = (r: AgentRef) => same(r, ref) || (!ref.tool && r.hostId === ref.hostId && r.agentId === ref.agentId);
  let open = current.open;
  let layout: LayoutNode | null = current.layout;
  for (let i = open.length - 1; i >= 0; i--)
    if (gone(open[i])) {
      layout = layout ? removeAt(layout, i) : null;
      open = open.filter((_, k) => k !== i);
    }
  return href({ page: "dashboard", view: current.view, open, layout });
}

/** Opens (or closes, if open) an agent's files or terminal as its own pane, right of the agent's chat. */
export function toolHref(ref: AgentRef, tool: PaneTool): string {
  const pane = { hostId: ref.hostId, agentId: ref.agentId, tool };
  if (isOpen(pane)) return closePaneHref(pane);
  // Right of this agent's last open pane (its chat, or a files/terminal pane opened earlier).
  const current = parse(location.hash);
  const mine = current.page === "dashboard" ? current.open.filter((r) => r.hostId === ref.hostId && r.agentId === ref.agentId) : [];
  return agentHref(pane, mine[mine.length - 1] ?? { hostId: ref.hostId, agentId: ref.agentId }, "add");
}

export function isOpen(ref: AgentRef): boolean {
  const current = parse(location.hash);
  return current.page === "dashboard" && current.open.some((r) => same(r, ref));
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

/** "Open agents in a new tab" (setting): read straight from storage so plain handlers can use it. */
export function opensInTab(): boolean {
  try {
    return JSON.parse(localStorage.getItem("agent-hub:prefs") ?? "{}").openAgentIn === "tab";
  } catch {
    return false;
  }
}

/** Where a list click goes: open the agent on the right, or close it if it is already open there. */
export function toggleHref(ref: AgentRef): string {
  return isOpen(ref) ? closePaneHref(ref) : agentHref(ref, undefined, "replace");
}

/** A list click: the same agent again closes its pane; a new tab (setting) always opens. */
export function toggleAgent(ref: AgentRef): void {
  if (!opensInTab() && isOpen(ref)) location.hash = closePaneHref(ref);
  else openAgent(ref);
}

/** Opens an agent the way the user chose: the right pane, or its own page in a new tab. */
export function openAgent(ref: AgentRef, mode: "add" | "replace" = "replace"): void {
  if (opensInTab()) window.open(`${location.pathname}${href({ page: "agent", ...ref })}`, "_blank", "noopener");
  else location.hash = agentHref(ref, undefined, mode);
}
