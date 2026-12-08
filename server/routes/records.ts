import type { FastifyInstance } from "fastify";
import type { Ctx } from "./ctx.js";
import { z } from "zod";

/** Routes: 메모장, 아이디어, 위키. */
export async function recordsRoutes(app: FastifyInstance, { records }: Ctx): Promise<void> {
  const kind = z.enum(["notes", "ideas", "wiki"]);
  app.get("/api/records/:kind", async (request) => ({ items: records.list(kind.parse((request.params as Record<string, string>).kind)) }));

  app.post("/api/records/notes", async (request) =>
    records.addNote(z.object({ title: z.string().max(200).optional(), body: z.string().max(200_000).optional(), pinned: z.boolean().optional() }).parse(request.body)),
  );
  app.patch("/api/records/notes/:id", async (request) =>
    records.updateNote((request.params as Record<string, string>).id, z.object({ title: z.string().max(200).optional(), body: z.string().max(200_000).optional(), pinned: z.boolean().optional() }).parse(request.body)),
  );

  const idea = z.object({ title: z.string().max(200).optional(), body: z.string().max(100_000).optional(), category: z.string().max(40).optional(), status: z.string().max(20).optional() });
  app.post("/api/records/ideas", async (request) => records.addIdea(idea.parse(request.body)));
  app.patch("/api/records/ideas/:id", async (request) => records.updateIdea((request.params as Record<string, string>).id, idea.parse(request.body)));
  app.post("/api/records/ideas/:id/comments", async (request) =>
    records.addComment((request.params as Record<string, string>).id, z.object({ body: z.string().min(1).max(10_000) }).parse(request.body).body),
  );
  app.delete("/api/records/ideas/:id/comments/:commentId", async (request) => {
    const { id, commentId } = request.params as Record<string, string>;
    return records.removeComment(id, commentId);
  });

  const wiki = z.object({ title: z.string().max(200).optional(), tag: z.string().max(40).optional(), content: z.string().max(500_000).optional() });
  app.post("/api/records/wiki", async (request) => records.addWiki(wiki.parse(request.body)));
  app.patch("/api/records/wiki/:id", async (request) => records.updateWiki((request.params as Record<string, string>).id, wiki.parse(request.body)));
  app.get("/api/records/wiki/:id/history", async (request) => ({ versions: records.wikiHistory((request.params as Record<string, string>).id) }));
  app.post("/api/records/wiki/:id/restore", async (request) =>
    records.restoreWiki((request.params as Record<string, string>).id, z.object({ at: z.string().max(40) }).parse(request.body).at),
  );

  app.delete("/api/records/:kind/:id", async (request) => {
    const { id } = request.params as Record<string, string>;
    await records.remove(kind.parse((request.params as Record<string, string>).kind), id);
    return { ok: true };
  });

  /** mynote (or hub) export: { notes, ideas, wiki } arrays. Items already here are skipped. */
  app.post("/api/records/import", { bodyLimit: 30 * 1024 * 1024 }, async (request) => {
    const body = z
      .object({ notes: z.array(z.unknown()).max(5000).optional(), ideas: z.array(z.unknown()).max(5000).optional(), wiki: z.array(z.unknown()).max(5000).optional() })
      .parse(request.body);
    return { added: await records.import(body) };
  });
}
