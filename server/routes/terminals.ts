import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";

/** Routes: terminals. */
export async function terminalsRoutes(app: FastifyInstance, { manager }: Ctx): Promise<void> {
  app.get("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
    const { hostId, workspaceId } = request.params as Record<string, string>;
    const result: Any = await manager.api(hostId).terminals.list({ workspaceId });
    return result.entries;
  });
  app.post("/api/hosts/:hostId/workspaces/:workspaceId/terminals", async (request) => {
    const { hostId, workspaceId } = request.params as Record<string, string>;
    const handle: Any = await manager.api(hostId).terminals.create({ workspaceId, size: { rows: 40, cols: 120 } } as any);
    return handle.current();
  });
  app.delete("/api/hosts/:hostId/terminals/:terminalId", async (request) => {
    const { hostId, terminalId } = request.params as Record<string, string>;
    await manager.api(hostId).terminals.ref(terminalId).kill();
    return { ok: true };
  });

  /**
   * A live terminal: binary frames are the terminal's output, text frames from the browser are
   * {t:"in", d} keystrokes or {t:"resize", rows, cols}.
   */
  app.get("/api/hosts/:hostId/terminals/:terminalId/stream", { websocket: true }, (socket, request) => {
    const { hostId, terminalId } = request.params as Record<string, string>;
    const q = request.query as Record<string, string | undefined>;
    const size = { rows: Math.max(5, Math.min(300, Number(q.rows) || 30)), cols: Math.max(10, Math.min(500, Number(q.cols) || 100)) };
    let term: ReturnType<ReturnType<typeof manager.connection>["openTerminal"]> | null = null;
    try {
      term = manager.connection(hostId).openTerminal(
        terminalId,
        size,
        (data) => socket.readyState === socket.OPEN && socket.send(data),
        (reason) => {
          if (socket.readyState === socket.OPEN) socket.send(JSON.stringify({ t: "end", reason }));
          socket.close();
        },
      );
    } catch (error) {
      socket.send(JSON.stringify({ t: "end", reason: (error as Error).message }));
      socket.close();
      return;
    }
    socket.on("message", (raw: Buffer) => {
      let m: Any;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (m.t === "in" && typeof m.d === "string" && m.d.length <= 64 * 1024) term?.input(m.d);
      else if (m.t === "resize" && Number.isFinite(m.rows) && Number.isFinite(m.cols))
        term?.resize(Math.max(5, Math.min(300, Math.round(m.rows))), Math.max(10, Math.min(500, Math.round(m.cols))));
    });
    socket.on("close", () => term?.close());
  });
}
