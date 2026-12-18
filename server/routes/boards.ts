import type { FastifyInstance } from "fastify";
import type { Any, Ctx } from "./ctx.js";
import { z } from "zod";
import { COLORS } from "../boards.js";
import { ALERT_PREFIX, RESULT_PREFIX } from "../controller.js";
import { actorOf } from "../audit.js";
import { commitStorageWrite } from "../storage.js";
import { RestoreGate } from "../restore.js";

/** Routes: boards (user mapping); favorites and their controller agent. */
export async function boardsRoutes(app: FastifyInstance, ctx: Ctx): Promise<void> {
  const { manager, boards, storage, controller, publishBoards, auth } = ctx;
  const gate = ctx.gate ?? new RestoreGate();
  const atomic = <T>(fn: () => Promise<T> | T): Promise<T> => gate.run(fn);
  app.get("/api/boards", async () => boards.get());
  const colorInput = z.enum(COLORS as [string, ...string[]]);
  app.post("/api/boards/groups", async (request) => {
    const body = z.object({ name: z.string().max(60), color: colorInput.optional() }).parse(request.body);
    return atomic(async () => {
      const group = await boards.addGroup(body.name, body.color);
      publishBoards();
      return group;
    });
  });
  app.patch("/api/boards/groups/:groupId", async (request) => {
    const body = z.object({ name: z.string().max(60).optional(), color: colorInput.optional(), hidden: z.boolean().optional() }).parse(request.body);
    return atomic(async () => {
      await boards.updateGroup((request.params as Record<string, string>).groupId, body);
      publishBoards();
      return boards.get();
    });
  });
  app.delete("/api/boards/groups/:groupId", async (request) => {
    return atomic(async () => {
      await boards.removeGroup((request.params as Record<string, string>).groupId);
      publishBoards();
      return boards.get();
    });
  });
  app.post("/api/boards/order", async (request) => {
    const body = z.object({ ids: z.array(z.string()).max(500) }).parse(request.body);
    return atomic(async () => {
      await boards.reorder(body.ids);
      publishBoards();
      return boards.get();
    });
  });
  // One shared notepad for the whole hub (the small memo next to the dock).
  app.get("/api/scratch", async () => (await storage.get<{ text: string; at: string }>("scratch")) ?? { text: "", at: null });
  app.put("/api/scratch", async (request) => {
    const { text } = z.object({ text: z.string().max(20000) }).parse(request.body);
    const value = { text: text.replace(/\r\n/g, "\n"), at: new Date().toISOString() };
    await gate.run(() => commitStorageWrite("scratch write", () => storage.set("scratch", value)));
    return value;
  });

  /** The controller's job and the hub-block protocol it uses to see and act on the favorites. */
  const CONTROLLER_ROLE = [
    "너는 사용자의 즐겨찾기 에이전트 중 하나다. 다른 즐겨찾기 에이전트의 상태를 보고, 시키면 대신 지시한다. 한국어로 짧고 분명하게 답한다.",
    "에이전트들은 여러 호스트에 있다. 직접 접근하지 말고, 허브에 요청한다: 답변 맨 끝에 ```hub 코드 블록을 쓰고 한 줄에 JSON 요청 하나씩 넣는다.",
    '  {"op":"status"}  즐겨찾기 전체 현황',
    '  {"op":"read","agent":1,"limit":10}  #1의 최근 대화',
    '  {"op":"send","agent":1,"text":"보낼 내용","mode":"queue"}  #1에게 메시지 (mode: queue=끝나면, steer=지금 끼어들기, interrupt=멈추고 보내기)',
    '  {"op":"stop","agent":1}  #1의 작업 멈추기',
    '  {"op":"permission","agent":1,"allow":true}  #1의 권한 요청 허용(false면 거절)',
    "agent는 목록 번호(#) 또는 에이전트 id다. 요청이 있으면 답이 끝난 뒤 허브가 실행하고 '" + RESULT_PREFIX + "'로 결과를 보내 준다. 그 결과를 보고 사용자에게 짧게 정리해 답한다.",
    "send, stop, permission은 사용자가 화면에서 확인해야 실행된다. 사용자가 시킨 일일 때만 요청한다. 조회(status, read)는 필요할 때 언제든 한다.",
    "즐겨찾기 에이전트가 작업을 끝내거나 오류가 나거나 권한을 요청하면 허브가 '" + ALERT_PREFIX + "'로 알려 준다. 그때는 짧게 정리하고 다음 할 일을 제안한다. 사용자가 시키지 않은 send/stop/permission은 요청하지 않는다.",
    "Paseo 도구로 다른 에이전트를 직접 다루지 않는다.",
  ].join("\n");

  app.post("/api/favorites/controller", async (request) => {
    const body = z.object({ hostId: z.string().min(1), provider: z.string().min(1), model: z.string().min(1) }).parse(request.body);
    return atomic(async () => {
      const conn = manager.connection(body.hostId);
      // Same folder choice as the usage probe: the most recently active agent's workspace.
      const recent = [...conn.agents.values()]
        .filter((a) => !a.archivedAt && a.workspaceId && conn.workspaces.has(a.workspaceId))
        .sort((x, y) => String(y.updatedAt).localeCompare(String(x.updatedAt)))[0];
      const workspaceId = recent?.workspaceId ?? [...conn.workspaces.keys()][0];
      if (!workspaceId) throw Object.assign(new Error("이 호스트에 워크스페이스가 없습니다."), { statusCode: 400 });
      const prompt = `${CONTROLLER_ROLE}\n\n[즐겨찾기 에이전트]\n${controller.brief(null)}\n\n준비됐으면 위 목록을 한 줄씩 짧게 정리해서 보고해라.`;
      const handle: Any = await manager
        .api(body.hostId)
        .workspaces.ref(workspaceId)
        .agents.create({
          config: { provider: `${body.provider}/${body.model}` },
          prompt,
          title: "즐겨찾기 정리",
        } as any);
      await boards.setController(`${body.hostId}:${handle.id}`);
      publishBoards();
      return { hostId: body.hostId, agentId: handle.id };
    });
  });

  /** Sends the controller the current favorites list (the user's "현황 알려주기"). */
  app.post("/api/favorites/brief", async () => {
    const key = boards.get().controller;
    if (!key) throw Object.assign(new Error("대화창에 연 에이전트가 없습니다."), { statusCode: 400 });
    const hostId = key.slice(0, key.indexOf(":"));
    const agentId = key.slice(key.indexOf(":") + 1);
    return manager.connection(hostId).send(agentId, `${RESULT_PREFIX}\n즐겨찾기 현황:\n${controller.brief()}\n\n위 목록 기준으로 상태를 짧게 보고해라.`, { activeTurnBehavior: "queue" });
  });

  /** What the controller asked for that waits for the user, and what was done. */
  app.get("/api/favorites/actions", async () => controller.state());
  /** "모두 실행" / "모두 취소" for one controller's requests (or all). */
  app.post("/api/favorites/actions", async (request) => {
    const { run, from } = z.object({ run: z.boolean(), from: z.string().max(300).optional() }).parse(request.body);
    return atomic(async () => ({ count: await controller.decideAll(run, from, { actor: actorOf(request, auth), ip: request.ip }) }));
  });

  /** Alerts, auto-allow rules and per-controller scope. */
  app.get("/api/favorites/config", async () => controller.getConfig());
  const key = z.string().min(3).max(300);
  app.put("/api/favorites/config", async (request) => {
    const body = z
      .object({
        notify: z.boolean().optional(),
        rules: z
          .array(z.object({ id: z.string().max(40), op: z.enum(["send", "stop", "permission", "*"]), agent: z.union([z.literal("*"), key]), from: z.union([z.literal("*"), key]) }))
          .max(100)
          .optional(),
        scopes: z.record(key, z.object({ wiki: z.array(z.string().max(100)).max(20) })).optional(),
        routes: z.array(z.object({ from: key, to: key, kinds: z.object({ finished: z.boolean(), error: z.boolean(), permission: z.boolean() }) })).max(400).optional(),
      })
      .parse(request.body);
    return controller.setConfig(body);
  });
  app.post("/api/favorites/actions/:id", async (request) => {
    const { run } = z.object({ run: z.boolean() }).parse(request.body);
    return atomic(async () => ({ result: await controller.decide((request.params as Record<string, string>).id, run, { actor: actorOf(request, auth), ip: request.ip }) }));
  });

  app.put("/api/boards/favorites", async (request) => {
    const { keys } = z.object({ keys: z.array(z.string().max(300)).max(200) }).parse(request.body);
    return atomic(async () => {
      await boards.orderFavorites(keys);
      publishBoards();
      return { ok: true };
    });
  });
  app.put("/api/boards/controller", async (request) => {
    const { hostId, agentId } = z.object({ hostId: z.string().min(1).max(100).optional(), agentId: z.string().min(1).max(200).optional() }).parse(request.body ?? {});
    return atomic(async () => {
      // Switching keeps every controller's waiting requests; each still answers its own.
      // A chat agent is not a favorite: the two groups stay apart.
      if (hostId && agentId && boards.get().favorites.includes(`${hostId}:${agentId}`)) await boards.setFavorite(hostId, agentId, false);
      await boards.setController(hostId && agentId ? `${hostId}:${agentId}` : null);
      publishBoards();
      return { ok: true };
    });
  });
  /** Takes a controller off the saved list; the agent itself stays. */
  app.delete("/api/boards/controllers/:key", async (request) => {
    const key = z.string().min(3).max(300).parse((request.params as Record<string, string>).key);
    return atomic(async () => {
      await boards.removeController(key);
      controller.reset(key);
      // Off the chat tabs: alerts no longer go to it (unless it is a favorite too).
      if (!boards.get().favorites.includes(key)) {
        const routes = controller.getConfig().routes.filter((r) => r.to !== key);
        if (routes.length !== controller.getConfig().routes.length) await controller.setConfig({ routes });
      }
      publishBoards();
      return { ok: true };
    });
  });
  app.put("/api/hosts/:hostId/agents/:agentId/favorite", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { on } = z.object({ on: z.boolean() }).parse(request.body);
    const key = `${hostId}:${agentId}`;
    return atomic(async () => {
      // Starring a chat agent moves it to the favorites (the two groups stay apart).
      if (on && boards.get().controllers.includes(key)) await boards.removeController(key);
      await boards.setFavorite(hostId, agentId, on);
      // Off the favorites: no alerts from it (a chat agent may still receive).
      if (!on) {
        const routes = controller.getConfig().routes.filter((r) => r.from !== key && (r.to !== key || boards.get().controllers.includes(key)));
        if (routes.length !== controller.getConfig().routes.length) await controller.setConfig({ routes });
      }
      publishBoards();
      return { ok: true };
    });
  });
  app.put("/api/hosts/:hostId/agents/:agentId/note", async (request) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { text } = z.object({ text: z.string().max(4000) }).parse(request.body);
    return atomic(async () => {
      await boards.setNote(hostId, agentId, text);
      publishBoards();
      return { ok: true };
    });
  });
  app.post("/api/boards/item-order", async (request) => {
    const body = z.object({ box: z.string().min(1).max(100), keys: z.array(z.string().min(1).max(300)).max(1000) }).parse(request.body);
    return atomic(async () => {
      await boards.setOrder(body.box, body.keys);
      publishBoards();
      return { ok: true };
    });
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
    return atomic(async () => {
      await boards.assign({ kind: body.kind, hostId: body.hostId, id: body.id }, body.groupId);
      publishBoards();
      return boards.get();
    });
  });
}
