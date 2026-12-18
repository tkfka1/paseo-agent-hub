import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Ctx } from "./ctx.js";
import { roomFor } from "../memory.js";
import { safeFileName, safeMime } from "../uploads.js";
import type { UploadedFile } from "../stores.js";

/**
 * The biggest file that can be dragged into a chat. Under 100 MB, which is what proxies in front of
 * a hub (Cloudflare's free plan, for one) let through. The hub holds the whole file in memory while it
 * passes it to the host: measured, a 100 MB file peaks about 170 MB above where the hub was.
 */
export const MAX_UPLOAD_BYTES = 90 * 1024 * 1024;
/** Uploads being passed on at once; a browser sends its files one at a time, so this is for several tabs. */
const MAX_AT_ONCE = 2;

const refuse = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode, code: "upload_refused" });
const tooBig = () => refuse(413, "파일은 90MB까지 올릴 수 있습니다.");
const noMemory = () => refuse(503, "지금은 허브 메모리가 모자라 이 큰 파일을 받을 수 없습니다. 잠시 후 다시 해 보세요.");
const busyError = () => Object.assign(new Error("다른 파일을 올리는 중입니다. 잠시 후 다시 해 주세요."), { statusCode: 429, code: "busy" });
const abortedError = (cause?: unknown) =>
  Object.assign(
    new Error(
      cause instanceof Error
        ? `파일을 받지 못했습니다: ${cause.message}`
        : cause !== undefined
          ? `파일을 받지 못했습니다: ${String(cause)}`
          : "파일을 받지 못했습니다: 연결이 끊어졌습니다.",
    ),
    { statusCode: 400, code: "upload_aborted", ...(cause !== undefined ? { cause } : {}) },
  );

export interface UploadPayloadStream extends NodeJS.ReadableStream {
  destroy?: (error?: Error) => unknown;
  readableEnded?: boolean;
}

/**
 * Reads an upload body into one buffer. Bounds and memory checks run before/while buffering;
 * stream aborts and early closes become a stable 400 `upload_aborted`.
 */
export function readUploadPayload(
  payload: UploadPayloadStream,
  contentLength: string | number | undefined,
  canHold: (bytes: number) => boolean = roomFor,
): Promise<Buffer> {
  const length = Number(contentLength);
  const known = Number.isFinite(length) && length > 0;
  if (Number.isFinite(length) && length > MAX_UPLOAD_BYTES) return Promise.reject(tooBig());
  if (known && !canHold(length)) return Promise.reject(noMemory());
  return new Promise<Buffer>((resolve, reject) => {
    const whole = known ? Buffer.allocUnsafe(length) : null;
    const parts: Buffer[] = [];
    let got = 0;
    let finished = false;
    const end = (error: Error | null, body?: Buffer) => {
      if (finished) return;
      finished = true;
      if (error) reject(error);
      else resolve(body ?? Buffer.alloc(0));
    };
    payload.on("data", (chunk: Buffer) => {
      if (got + chunk.length > (known ? length : MAX_UPLOAD_BYTES)) return end(tooBig());
      // Chunked uploads have no announced length to pre-check; check as the buffer grows.
      if (!known && !canHold(got + chunk.length)) return end(noMemory());
      if (whole) chunk.copy(whole, got);
      else parts.push(chunk);
      got += chunk.length;
    });
    payload.on("end", () => end(known && got !== length ? refuse(400, "파일이 끝까지 오지 않았습니다.") : null, whole ?? Buffer.concat(parts)));
    payload.on("error", (error: Error) => end(abortedError(error)));
    payload.on("aborted", () => end(abortedError()));
    payload.on("close", () => {
      if (!finished && !payload.readableEnded) end(abortedError());
    });
  });
}

const uploadPath = /^\/api\/hosts\/[^/?]+\/agents\/[^/?]+\/upload(?:\?|$)/;

/** Routes: files dragged into a chat (stored on the agent's host, then attached to a message by id). */
export async function uploadsRoutes(app: FastifyInstance, { manager, uploads }: Ctx): Promise<void> {
  let inFlight = 0;
  /** A reserved upload slot belongs to its request until parsing fails or the route finishes. */
  const reserved = new WeakSet<object>();
  const release = (request: FastifyRequest) => {
    if (reserved.delete(request)) inFlight -= 1;
  };
  // The file's bytes, as is. The body is read straight into one buffer of the announced size (no
  // second copy while it arrives), and refused before reading when it is too big or the hub is busy.
  // The busy slot is reserved here, before buffering, so concurrent bodies cannot all allocate first.
  app.addContentTypeParser("application/octet-stream", (request, payload, done) => {
    const upload = request.method === "POST" && uploadPath.test(request.url);
    if (upload) {
      if (inFlight >= MAX_AT_ONCE) return done(busyError(), undefined);
      inFlight += 1;
      reserved.add(request);
    }
    void readUploadPayload(payload as unknown as UploadPayloadStream, request.headers["content-length"]).then(
      (body) => done(null, body),
      (error: unknown) => {
        if (upload) release(request);
        done(error as Error, undefined);
      },
    );
  });
  app.post("/api/hosts/:hostId/agents/:agentId/upload", async (request, reply) => {
    try {
      const { hostId, agentId } = request.params as Record<string, string>;
      const { name, type } = z.object({ name: z.string().min(1).max(500), type: z.string().max(120).optional() }).parse(request.query);
      const body = request.body;
      if (!Buffer.isBuffer(body)) return reply.code(415).send({ error: "파일 내용이 필요합니다.", code: "invalid_request", detail: null });
      if (!body.byteLength) return reply.code(400).send({ error: "빈 파일은 올릴 수 없습니다.", code: "empty_file", detail: null });
      if (!manager.agents().some((a) => a.hostId === hostId && a.id === agentId)) return reply.code(404).send({ error: "에이전트를 찾을 수 없습니다.", code: "not_found", detail: null });
      const raw = request.raw;
      const socket = raw.socket;
      if (raw.destroyed && !raw.complete) throw abortedError();
      let aborted = false;
      let rejectAbort!: (error: Error) => void;
      const abortedPromise = new Promise<never>((_, reject) => {
        rejectAbort = reject;
      });
      const failAbort = () => {
        if (aborted) return;
        aborted = true;
        rejectAbort(abortedError());
      };
      const onAborted = () => failAbort();
      const onSocketClose = () => {
        if (!reply.raw.writableEnded) failAbort();
      };
      raw.once("aborted", onAborted);
      socket?.once("close", onSocketClose);
      let uploadPromise: Promise<UploadedFile> | null = null;
      try {
        uploadPromise = manager.connection(hostId).uploadFile(body, safeFileName(name), safeMime(type));
        const file = await Promise.race([uploadPromise, abortedPromise]);
        if (aborted) throw abortedError();
        uploads.add(hostId, agentId, file);
        request.log.info({ hostId, agentId, size: file.size }, "file uploaded to a host");
        return { id: file.id, fileName: file.fileName, mimeType: file.mimeType, size: file.size };
      } catch (error) {
        if (aborted && uploadPromise) {
          // The client is gone; let the host call settle without registering its result or leaving an unhandled rejection.
          void uploadPromise.then(
            (file) => request.log.warn({ hostId, agentId, uploadId: file.id }, "host upload finished after client abort; not registered"),
            (failure: unknown) => request.log.warn({ hostId, agentId, error: failure instanceof Error ? failure.message : String(failure) }, "host upload failed after client abort"),
          );
        }
        throw error;
      } finally {
        raw.removeListener("aborted", onAborted);
        socket?.removeListener("close", onSocketClose);
      }
    } finally {
      release(request);
    }
  });
}
