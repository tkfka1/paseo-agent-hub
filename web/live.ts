import { gateRequired, probeGate } from "./gate";
import { useEffect, useSyncExternalStore } from "react";
import { automationChanged } from "./automation";
import { agentKey, type Agent, type Boards, type Host, type Workspace } from "./types";

type Listener = () => void;
type TimelineListener = (message: TimelineMessage) => void;

export interface TimelineMessage {
  hostId: string;
  agentId: string;
  event: any;
  seq?: number;
  epoch?: string;
  timestamp?: string;
}

interface Snapshot {
  connected: boolean;
  hosts: Host[];
  agents: Agent[];
  workspaces: Workspace[];
  boards: Boards;
  /** What the favorites' controller asked for that waits for the user, and what was done. */
  controller: ControllerState;
}

/** Hosts whose provider list the hub refreshed. */
export const providersChanged = new Set<(hostId: string) => void>();

export interface ControllerAction {
  id: string;
  summary: string;
  at: string;
  /** The controller that asked, `${hostId}:${agentId}` */
  from?: string;
  op: { op: string };
}
export interface ControllerState {
  pending: ControllerAction[];
  log: Array<{ at: string; summary: string; result: string; from?: string; by?: "user" | "rule" }>;
  config?: import("./api").FavoritesConfig;
}

/** One WebSocket to the hub server; holds the live directory of every host. */
class LiveStore {
  private snapshot: Snapshot = { connected: false, hosts: [], agents: [], workspaces: [], boards: { groups: [], assign: {} }, controller: { pending: [], log: [] } };
  private hosts = new Map<string, Host>();
  private agents = new Map<string, Agent>();
  private workspaces = new Map<string, Workspace[]>();
  private listeners = new Set<Listener>();
  private timelineListeners = new Map<string, Set<TimelineListener>>();
  /** Someone (this or another browser) changed 메모장/아이디어/위키 of a kind. */
  readonly recordListeners = new Set<(kind: string) => void>();
  private socket: WebSocket | null = null;
  private retry = 0;

  private stopped = false;

  stop(): void {
    this.stopped = true;
    this.socket?.close();
    this.socket = null;
  }

  start(): void {
    this.stopped = false;
    if (this.socket) return;
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/ws`;
    const socket = new WebSocket(url);
    this.socket = socket;
    socket.onopen = () => {
      this.retry = 0;
      for (const key of this.timelineListeners.keys()) this.sendWatch("watch", key);
    };
    socket.onmessage = (event) => this.handle(JSON.parse(event.data));
    socket.onclose = () => {
      this.socket = null;
      this.update({ connected: false });
      if (this.stopped) return;
      const delay = Math.min(15_000, 500 * 2 ** this.retry++);
      setTimeout(() => {
        if (this.stopped) return;
        // The socket can close because the hub session or a sign-in proxy in front of it expired.
        void probeGate().then((state) => {
          if (state === "gate") gateRequired();
          else if (state === "out") window.dispatchEvent(new Event("agent-hub:logged-out"));
          else this.start();
        });
      }, delay);
    };
  }

  private sendWatch(t: "watch" | "unwatch", key: string): void {
    const [hostId, agentId] = splitKey(key);
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ t, hostId, agentId }));
  }

  private handle(message: any): void {
    switch (message.t) {
      case "state":
        this.hosts = new Map(message.hosts.map((host: Host) => [host.id, host]));
        this.agents = new Map(message.agents.map((agent: Agent) => [agentKey(agent), agent]));
        this.workspaces = new Map();
        for (const ws of message.workspaces as Workspace[]) {
          const list = this.workspaces.get(ws.hostId) ?? [];
          list.push(ws);
          this.workspaces.set(ws.hostId, list);
        }
        this.update({ connected: true, boards: message.boards ?? { groups: [], assign: {} } });
        break;
      case "boards":
        this.update({ boards: message.boards });
        break;
      case "host":
        this.hosts.set(message.host.id, message.host);
        this.update();
        break;
      case "host_rm":
        this.hosts.delete(message.hostId);
        for (const key of [...this.agents.keys()]) if (key.startsWith(`${message.hostId}:`)) this.agents.delete(key);
        this.workspaces.delete(message.hostId);
        this.update();
        break;
      case "agents":
        for (const key of [...this.agents.keys()]) if (key.startsWith(`${message.hostId}:`)) this.agents.delete(key);
        for (const agent of message.agents as Agent[]) this.agents.set(agentKey(agent), agent);
        this.update();
        break;
      case "agent":
        this.agents.set(agentKey(message.agent), message.agent);
        this.update();
        break;
      case "agent_rm":
        this.agents.delete(`${message.hostId}:${message.agentId}`);
        this.update();
        break;
      case "workspaces":
        this.workspaces.set(message.hostId, message.workspaces);
        this.update();
        break;
      case "records":
        for (const fn of this.recordListeners) fn(message.kind);
        break;
      case "controller":
        this.update({ controller: message.state });
        break;
      case "providers":
        // The hub refreshed this host's providers: model pickers fetch the list again.
        for (const fn of providersChanged) fn(message.hostId);
        break;
      case "automation":
        automationChanged(message.config);
        break;
      case "tl":
        for (const fn of this.timelineListeners.get(`${message.hostId}:${message.agentId}`) ?? []) fn(message);
        break;
    }
  }

  private update(patch: Partial<Snapshot> = {}): void {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      hosts: [...this.hosts.values()],
      agents: [...this.agents.values()],
      workspaces: [...this.workspaces.values()].flat(),
    };
    for (const fn of this.listeners) fn();
  }

  subscribe = (fn: Listener) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = () => this.snapshot;

  watchTimeline(hostId: string, agentId: string, fn: TimelineListener): () => void {
    const key = `${hostId}:${agentId}`;
    let set = this.timelineListeners.get(key);
    if (!set) {
      set = new Set();
      this.timelineListeners.set(key, set);
      this.sendWatch("watch", key);
    }
    set.add(fn);
    return () => {
      const current = this.timelineListeners.get(key);
      if (!current) return;
      current.delete(fn);
      if (current.size === 0) {
        this.timelineListeners.delete(key);
        this.sendWatch("unwatch", key);
      }
    };
  }
}

function splitKey(key: string): [string, string] {
  const index = key.indexOf(":");
  return [key.slice(0, index), key.slice(index + 1)];
}

export const live = new LiveStore();

export function useLive(): Snapshot {
  return useSyncExternalStore(live.subscribe, live.getSnapshot);
}

export function useTimelineEvents(hostId: string, agentId: string, fn: TimelineListener): void {
  useEffect(() => live.watchTimeline(hostId, agentId, fn), [hostId, agentId, fn]);
}
