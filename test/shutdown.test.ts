import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import { closeFastifyWithGrace } from "../server/shutdown.ts";

const baseFor = (app: FastifyInstance): string => {
  const address = app.server.address();
  assert.ok(address && typeof address === "object", "server must have a TCP address");
  return `http://127.0.0.1:${address.port}`;
};

const closeWithinBound = async (app: FastifyInstance, graceMs: number, boundMs: number): Promise<number> => {
  const started = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`close did not complete within ${boundMs}ms`)), boundMs);
  });
  try {
    await Promise.race([closeFastifyWithGrace(app, graceMs), timeout]);
  } catch (error) {
    app.server.closeAllConnections();
    await app.close().catch(() => {});
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return performance.now() - started;
};

test("closeFastifyWithGrace bounds shutdown with an active unfinished HTTP response", async () => {
  const app = Fastify();
  app.get("/partial", (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/plain" });
    reply.raw.write("partial");
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(`${baseFor(app)}/partial`);
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "partial");

  const elapsed = await closeWithinBound(app, 50, 1_000);
  assert.ok(elapsed < 1_000, `shutdown took ${elapsed}ms`);
});

test("closeFastifyWithGrace bounds shutdown after a client aborts a partially written response", async () => {
  const app = Fastify();
  app.get("/partial", (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/plain" });
    reply.raw.write("partial");
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  const response = await fetch(`${baseFor(app)}/partial`, { signal: controller.signal });
  const reader = response.body!.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "partial");
  controller.abort();
  await reader.cancel().catch(() => {});

  const elapsed = await closeWithinBound(app, 50, 1_000);
  assert.ok(elapsed < 1_000, `shutdown took ${elapsed}ms`);
});

test("closeFastifyWithGrace lets a short in-flight response finish within the grace period", async () => {
  const app = Fastify();
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  app.get("/slow", async () => {
    markStarted();
    await gate;
    return { ok: true };
  });
  await app.listen({ host: "127.0.0.1", port: 0 });

  const responsePromise = fetch(`${baseFor(app)}/slow`);
  await started;
  const closing = closeFastifyWithGrace(app, 500);
  release();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  await closing;
});
