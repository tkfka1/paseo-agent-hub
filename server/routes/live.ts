import type { FastifyInstance } from "fastify";
import { slimItem } from "../timeline.js";
import { metrics } from "../metrics.js";
import type { Any, Ctx } from "./ctx.js";

/** Routes: live updates. */
export async function liveRoutes(app: FastifyInstance, { manager, boards, controller }: Ctx): Promise<void> {
  app.get("/api/ws", { websocket: true }, (socket) => {
    metrics.wsConnections.inc();
    const send = (message: unknown) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    };
    send({ t: "state", hosts: manager.hosts(), agents: manager.agents(), workspaces: manager.workspaces(), boards: boards.get() });
    send({ t: "controller", state: controller.state() });

    const forward: Array<[string, (payload: unknown) => void]> = [
      ["host", (host) => send({ t: "host", host })],
      ["providers", (p) => send({ t: "providers", ...(p as object) })],
      ["boards", (value) => send({ t: "boards", boards: value })],
      ["host_rm", (payload) => send({ t: "host_rm", ...(payload as Any) })],
      ["agents", (payload) => send({ t: "agents", ...(payload as Any) })],
      ["agent", (agent) => send({ t: "agent", agent })],
      ["agent_rm", (payload) => send({ t: "agent_rm", ...(payload as Any) })],
      ["workspaces", (payload) => send({ t: "workspaces", ...(payload as Any) })],
      ["controller", (state) => send({ t: "controller", state })],
      ["automation", (config) => send({ t: "automation", config })],
      ["records", (payload) => send({ t: "records", ...(payload as Any) })],
    ];
    for (const [event, handler] of forward) manager.on(event, handler);

    const watches = new Map<string, () => void>();
    socket.on("message", (raw: Buffer) => {
      let message: Any;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const key = `${message.hostId}:${message.agentId}`;
      if (message.t === "watch" && !watches.has(key)) {
        try {
          watches.set(
            key,
            manager.watchTimeline(message.hostId, message.agentId, (raw: unknown) => {
              const update = raw as Any;
              const event = update.event?.item ? { ...update.event, item: slimItem(message.hostId, message.agentId, update.event.item) } : update.event;
              send({ t: "tl", hostId: message.hostId, agentId: message.agentId, event, seq: update.seq, epoch: update.epoch, timestamp: update.timestamp });
            }),
          );
        } catch (error) {
          send({ t: "tl_error", hostId: message.hostId, agentId: message.agentId, error: (error as Error).message });
        }
      } else if (message.t === "unwatch") {
        watches.get(key)?.();
        watches.delete(key);
      } else if (message.t === "ping") {
        send({ t: "pong", ...(typeof message.id === "string" ? { id: message.id } : {}) });
      }
    });
    socket.on("close", () => {
      metrics.wsConnections.dec();
      for (const [event, handler] of forward) manager.off(event, handler);
      for (const release of watches.values()) release();
      watches.clear();
    });
  });
}
