import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Ctx } from "./ctx.js";
import { roomFor } from "../memory.js";
import { metrics } from "../metrics.js";
import { safeFileName, safeMime } from "../uploads.js";

/**
 * The biggest file that can be dragged into a chat. Under 100 MB, which is what proxies in front of a
 * hub (Cloudflare's free plan, for one) let through. The hub holds the whole file in memory while it
 * passes it to the host: measured, a 100 MB file peaks about 170 MB above where the hub was.
 */
export const MAX_UPLOAD_BYTES = 90 * 1024 * 1024;
/** Uploads being passed on at once; a browser sends its files one at a time, so this is for several tabs. */
const MAX_AT_ONCE = 2;

const refuse = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode, code: "upload_refused" });

/** Routes: files dragged into a chat (stored on the agent's host, then attached to a message by id). */
export async function uploadsRoutes(app: FastifyInstance, { manager, uploads }: Ctx): Promise<void> {
  let inFlight = 0;
  // The file's bytes, as is. The body is read straight into one buffer of the announced size (no
  // second copy while it arrives), and refused before reading when it is too big.
  app.addContentTypeParser("application/octet-stream", (request, payload, done) => {
    const length = Number(request.headers["content-length"]);
    if (length > MAX_UPLOAD_BYTES) return done(refuse(413, "파일은 90MB까지 올릴 수 있습니다."), undefined);
    // Better a polite no than a hub that runs out of memory and restarts for everyone.
    if (Number.isFinite(length) && !roomFor(length)) return done(refuse(503, "지금은 허브 메모리가 모자라 이 큰 파일을 받을 수 없습니다. 잠시 후 다시 해 보세요."), undefined);
    const known = Number.isFinite(length) && length > 0;
    const whole = known ? Buffer.allocUnsafe(length) : null;
    const parts: Buffer[] = [];
    let got = 0;
    let finished = false;
    const end = (error: Error | null, body?: Buffer) => {
      if (finished) return;
      finished = true;
      if (error) payload.destroy();
      done(error, body);
    };
    payload.on("data", (chunk: Buffer) => {
      if (got + chunk.length > (known ? length : MAX_UPLOAD_BYTES)) return end(refuse(413, "파일은 90MB까지 올릴 수 있습니다."));
      if (whole) chunk.copy(whole, got);
      else parts.push(chunk);
      got += chunk.length;
    });
    payload.on("end", () => end(known && got !== length ? refuse(400, "파일이 끝까지 오지 않았습니다.") : null, whole ?? Buffer.concat(parts)));
    payload.on("error", (error: Error) => end(Object.assign(new Error(`파일을 받지 못했습니다: ${error.message}`), { statusCode: 400, code: "upload_aborted" })));
  });
  app.post("/api/hosts/:hostId/agents/:agentId/upload", async (request, reply) => {
    const { hostId, agentId } = request.params as Record<string, string>;
    const { name, type } = z.object({ name: z.string().min(1).max(500), type: z.string().max(120).optional() }).parse(request.query);
    const body = request.body;
    if (!Buffer.isBuffer(body)) return reply.code(415).send({ error: "파일 내용이 필요합니다.", code: "invalid_request", detail: null });
    if (!body.byteLength) return reply.code(400).send({ error: "빈 파일은 올릴 수 없습니다.", code: "empty_file", detail: null });
    if (!manager.agents().some((a) => a.hostId === hostId && a.id === agentId)) return reply.code(404).send({ error: "에이전트를 찾을 수 없습니다.", code: "not_found", detail: null });
    if (inFlight >= MAX_AT_ONCE) return reply.code(429).send({ error: "다른 파일을 올리는 중입니다. 잠시 후 다시 해 주세요.", code: "busy", detail: null });
    inFlight++;
    try {
      const file = await manager.connection(hostId).uploadFile(body, safeFileName(name), safeMime(type));
      uploads.add(hostId, agentId, file);
      metrics.uploads.inc({ result: "ok" });
      request.log.info({ hostId, agentId, size: file.size }, "file uploaded to a host");
      return { id: file.id, fileName: file.fileName, mimeType: file.mimeType, size: file.size };
    } catch (error) {
      metrics.uploads.inc({ result: "error" });
      throw error;
    } finally {
      inFlight--;
    }
  });
}
