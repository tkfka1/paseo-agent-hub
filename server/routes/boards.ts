import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";
import { z } from "zod";
import { COLORS } from "../boards.js";

/** Routes: boards (user mapping); favorites and their controller agent. */
export async function boardsRoutes(app: FastifyInstance, { manager, boards, storage, autoApprover, publishBoards }: Ctx): Promise<void> {
  app.get("/api/boards", async () => boards.get());
  const colorInput = z.enum(COLORS as [string, ...string[]]);
  app.post("/api/boards/groups", async (request) => {
    const body = z.object({ name: z.string().max(60), color: colorInput.optional() }).parse(request.body);
    const group = await boards.addGroup(body.name, body.color);
    publishBoards();
    return group;
  });
  app.patch("/api/boards/groups/:groupId", async (request) => {
    const body = z.object({ name: z.string().max(60).optional(), color: colorInput.optional(), hidden: z.boolean().optional() }).parse(request.body);
    await boards.updateGroup((request.params as Any).groupId, body);
    publishBoards();
    return boards.get();
  });
  app.delete("/api/boards/groups/:groupId", async (request) => {
    await boards.removeGroup((request.params as Any).groupId);
    publishBoards();
    return boards.get();
  });
  app.post("/api/boards/order", async (request) => {
    const body = z.object({ ids: z.array(z.string()).max(500) }).parse(request.body);
    await boards.reorder(body.ids);
    publishBoards();
    return boards.get();
  });
  // One shared notepad for the whole hub (the small memo next to the dock).
  app.get("/api/scratch", async () => (await storage.get<{ text: string; at: string }>("scratch")) ?? { text: "", at: null });
  app.put("/api/scratch", async (request) => {
    const { text } = z.object({ text: z.string().max(20000) }).parse(request.body);
    const value = { text: text.replace(/\r\n/g, "\n"), at: new Date().toISOString() };
    await storage.set("scratch", value);
    return value;
  });

  /** What the controller agent is told about the favorites (and how to reach them). */
  function favoritesBrief(controllerHostId: string | null): string {
    const views = manager.hosts();
    const lines = boards.get().favorites.map((key) => {
      const [hostId, agentId] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      const agent = manager.agents().find((a) => a.hostId === hostId && a.id === agentId);
      const host = views.find((h) => h.id === hostId);
      const where = hostId === controllerHostId ? "이 호스트" : `serverId ${host?.serverId ?? "알 수 없음"}`;
      return `- ${agent?.title ?? "(제목 없음)"} | ${agent?.provider ?? "?"}${agent?.model ? `/${agent.model}` : ""} | 호스트 ${host?.label ?? hostId} (${where}) | agentId ${agentId} | 상태 ${agent?.status ?? "알 수 없음"}`;
    });
    return [
      "[즐겨찾기 에이전트 현황]",
      lines.length ? lines.join("\n") : "(즐겨찾기한 에이전트가 없습니다)",
    ].join("\n");
  }

  const READ_ONLY_PASEO_TOOLS = ["list_agents", "get_agent_status", "get_agent_activity", "list_pending_permissions", "list_hosts", "list_workspaces"];

  const CONTROLLER_ROLE = [
    "너는 사용자가 즐겨찾기한 Paseo 에이전트들을 관리하는 관제 에이전트다. 한국어로 짧고 분명하게 답한다.",
    "Paseo 도구(list_agents, get_agent_status, get_agent_activity, send_agent_prompt, respond_to_permission, list_pending_permissions 등)로 상태를 보고 지시한다.",
    "다른 호스트에 있는 에이전트는 아래 목록의 serverId를 serverId 인자로 넘겨서 다룬다. 그 호스트가 연결되지 않았다는 오류가 나면, 허브의 즐겨찾기 화면에서 '다른 호스트 연결'을 눌러 달라고 안내한다.",
    "사용자가 시키기 전에는 다른 에이전트에게 메시지를 보내거나, 멈추거나, 권한을 승인하지 않는다. 확인만 해서 보고한다.",
    "목록은 사용자가 '현황 알려주기'를 누를 때 새로 온다.",
  ].join("\n");

  app.post("/api/favorites/controller", async (request) => {
    const body = z.object({ hostId: z.string().min(1), provider: z.string().min(1), model: z.string().min(1) }).parse(request.body);
    const conn = manager.connection(body.hostId);
    // Same folder choice as the usage probe: the most recently active agent's workspace.
    const recent = [...conn.agents.values()]
      .filter((a) => !a.archivedAt && a.workspaceId && conn.workspaces.has(a.workspaceId))
      .sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)))[0];
    const workspaceId = recent?.workspaceId ?? [...conn.workspaces.keys()][0];
    if (!workspaceId) throw Object.assign(new Error("이 호스트에 워크스페이스가 없습니다."), { statusCode: 400 });
    const prompt = `${CONTROLLER_ROLE}\n\n${favoritesBrief(body.hostId)}\n\n준비됐으면 지금 즐겨찾기 에이전트들의 상태를 한 줄씩 짧게 보고해라.`;
    const handle: Any = await manager
      .api(body.hostId)
      .workspaces.ref(workspaceId)
      .agents.create({
        config: { provider: `${body.provider}/${body.model}` },
        prompt,
        title: "즐겨찾기 관제",
      } as any);
    // Looking is free for the controller; anything that acts on another agent (send, stop, approve) still asks.
    // Tool names differ per provider (Kiro "Running: @paseo/x", Claude "mcp__paseo__x").
    for (const tool of READ_ONLY_PASEO_TOOLS)
      for (const name of [`Running: @paseo/${tool}`, `mcp__paseo__${tool}`, `paseo_${tool}`])
        await autoApprover.add({ scope: { type: "agent", hostId: body.hostId, agentId: handle.id }, tool: name }).catch(() => {});
    await boards.setController(`${body.hostId}:${handle.id}`);
    publishBoards();
    return { hostId: body.hostId, agentId: handle.id };
  });

  /** Sends the controller the current favorites list (the user's "현황 알려주기"). */
  app.post("/api/favorites/brief", async () => {
    const key = boards.get().controller;
    if (!key) throw Object.assign(new Error("관제 에이전트가 없습니다."), { statusCode: 400 });
    const hostId = key.slice(0, key.indexOf(":"));
    const agentId = key.slice(key.indexOf(":") + 1);
    return manager.connection(hostId).send(agentId, `${favoritesBrief(hostId)}\n\n위 목록 기준으로 상태를 짧게 보고해라.`, { activeTurnBehavior: "queue" });
  });

  /**
   * Connects the controller's Paseo daemon to the hub's other hosts, so the controller can reach agents
   * there with Paseo's own tools (serverId). This hands that daemon (and its agents) access to those hosts,
   * so it only runs when the user presses the button.
   */
  app.post("/api/favorites/link", async () => {
    const key = boards.get().controller;
    if (!key) throw Object.assign(new Error("관제 에이전트가 없습니다."), { statusCode: 400 });
    const hostId = key.slice(0, key.indexOf(":"));
    return { results: await manager.linkHosts(hostId) };
  });

  app.put("/api/boards/controller", async (request) => {
    const { hostId, agentId } = z.object({ hostId: z.string().min(1).max(100).optional(), agentId: z.string().min(1).max(200).optional() }).parse(request.body ?? {});
    await boards.setController(hostId && agentId ? `${hostId}:${agentId}` : null);
    publishBoards();
    return { ok: true };
  });
  app.put("/api/hosts/:hostId/agents/:agentId/favorite", async (request) => {
    const { hostId, agentId } = request.params as Any;
    const { on } = z.object({ on: z.boolean() }).parse(request.body);
    await boards.setFavorite(hostId, agentId, on);
    publishBoards();
    return { ok: true };
  });
  app.put("/api/hosts/:hostId/agents/:agentId/note", async (request) => {
    const { hostId, agentId } = request.params as Any;
    const { text } = z.object({ text: z.string().max(4000) }).parse(request.body);
    await boards.setNote(hostId, agentId, text);
    publishBoards();
    return { ok: true };
  });
  app.post("/api/boards/item-order", async (request) => {
    const body = z.object({ box: z.string().min(1).max(100), keys: z.array(z.string().min(1).max(300)).max(1000) }).parse(request.body);
    await boards.setOrder(body.box, body.keys);
    publishBoards();
    return { ok: true };
  });
  app.post("/api/boards/assign", async (request) => {
    const body = z
      .object({
        kind: z.enum(["agent", "workspace"]),
        hostId: z.string().min(1),
        id: z.string().min(1),
        groupId: z.string().nullable(),
      })
      .parse(request.body);
    await boards.assign({ kind: body.kind, hostId: body.hostId, id: body.id }, body.groupId);
    publishBoards();
    return boards.get();
  });
}
