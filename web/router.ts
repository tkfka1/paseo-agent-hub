import { useEffect, useState } from "react";

/** Minimal hash router: #/, #/hosts, #/agent/<hostId>/<agentId>, #/new */
export type Route =
  | { page: "dashboard" }
  | { page: "hosts" }
  | { page: "new" }
  | { page: "agent"; hostId: string; agentId: string };

function parse(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").map(decodeURIComponent);
  if (parts[0] === "hosts") return { page: "hosts" };
  if (parts[0] === "new") return { page: "new" };
  if (parts[0] === "agent" && parts[1] && parts[2]) return { page: "agent", hostId: parts[1], agentId: parts[2] };
  return { page: "dashboard" };
}

export function href(route: Route): string {
  switch (route.page) {
    case "hosts":
      return "#/hosts";
    case "new":
      return "#/new";
    case "agent":
      return `#/agent/${encodeURIComponent(route.hostId)}/${encodeURIComponent(route.agentId)}`;
    default:
      return "#/";
  }
}

export function navigate(route: Route): void {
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
