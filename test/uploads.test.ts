import { test } from "node:test";
import assert from "node:assert/strict";
import { UploadRegistry, safeFileName, safeMime } from "../server/uploads.ts";
import { HeldStore, attachmentOptions, type UploadedFile } from "../server/stores.ts";
import { ThumbStore } from "../server/thumbs.ts";
import { memoryStorage } from "./helpers.ts";

const file = (id: string): UploadedFile => ({ type: "uploaded_file", id, fileName: `${id}.csv`, mimeType: "text/csv", size: 20, path: `/home/u/.paseo/uploads/${id}/${id}.csv` });

test("file names lose folders and control characters, and stay short", () => {
  assert.equal(safeFileName("../../etc/passwd"), "passwd");
  assert.equal(safeFileName("C:\\Users\\a\\명단 테스트.csv"), "명단 테스트.csv");
  assert.equal(safeFileName("a\u0000b\nc.txt"), "abc.txt");
  assert.equal(safeFileName("..."), "file");
  assert.equal(safeFileName(".env"), "env");
  assert.equal(safeFileName(""), "file");
  const long = safeFileName(`${"가".repeat(200)}.pdf`);
  assert.ok(Buffer.byteLength(long) <= 120 && long.endsWith(".pdf"), long);
});

test("a MIME type is kept only when it looks like one", () => {
  assert.equal(safeMime("Application/PDF"), "application/pdf");
  assert.equal(safeMime("text/csv"), "text/csv");
  assert.equal(safeMime("<script>"), "application/octet-stream");
  assert.equal(safeMime(undefined), "application/octet-stream");
});

test("a message can only carry files this hub uploaded for that agent, and only for a while", () => {
  const reg = new UploadRegistry();
  reg.add("h1", "a1", file("u1"), 1_000);
  assert.deepEqual(reg.resolve("h1", "a1", ["u1"], 2_000).map((f) => f.id), ["u1"]);
  assert.throws(() => reg.resolve("h1", "a2", ["u1"], 2_000), /다시 올려/, "another agent's file");
  assert.throws(() => reg.resolve("h2", "a1", ["u1"], 2_000), /다시 올려/, "another host's file");
  assert.throws(() => reg.resolve("h1", "a1", ["../x"], 2_000), /다시 올려/, "made-up id");
  assert.throws(() => reg.resolve("h1", "a1", ["u1"], 1_000 + 13 * 3_600_000), /다시 올려/, "after 12 hours");
  for (let i = 0; i < 600; i++) reg.add("h1", "a1", file(`n${i}`), 5_000);
  assert.throws(() => reg.resolve("h1", "a1", ["u1"], 6_000), /다시 올려/, "the oldest are forgotten past 500");
  assert.equal(reg.resolve("h1", "a1", ["n599"], 6_000).length, 1);
});

test("pictures and files go to Paseo as images and attachments, with one message id", () => {
  assert.deepEqual(attachmentOptions(undefined), {});
  assert.deepEqual(attachmentOptions({ messageId: "m" }), {});
  assert.deepEqual(attachmentOptions({ messageId: "m", files: [file("u1")] }), { messageId: "m", attachments: [file("u1")] });
  assert.deepEqual(attachmentOptions({ messageId: "m", images: [{ data: "AA==", mimeType: "image/png" }], files: [file("u1")] }), {
    messageId: "m",
    images: [{ data: "AA==", mimeType: "image/png" }],
    attachments: [file("u1")],
  });
});

test("a held message keeps its files, also when it has no pictures", () => {
  const saves: unknown[] = [];
  const held = new HeldStore((items) => saves.push(JSON.parse(JSON.stringify(items))));
  held.load({});
  held.add("h1", "a1", "see the file", { files: [file("u1")], messageId: "m1" });
  held.add("h1", "a1", "plain");
  const [first, second] = held.list("h1", "a1");
  assert.equal(first.files?.[0].id, "u1");
  assert.equal(first.messageId, "m1");
  assert.equal(second.files, undefined);
  const reloaded = new HeldStore(() => {});
  reloaded.load(saves.at(-1) as never);
  assert.equal(reloaded.list("h1", "a1")[0].files?.[0].path, file("u1").path, "survives a restart");
});

test("the names of attached files are kept per message, and forgotten with the oldest messages", async () => {
  const storage = memoryStorage();
  const store = new ThumbStore(storage, 2);
  await store.load();
  await store.putFiles("m1", [{ fileName: "a.csv", size: 20, mimeType: "text/csv" }]);
  await store.put("m2", ["data:image/jpeg;base64,AA=="]);
  assert.deepEqual(await store.getFiles(["m1", "m2", "none"]), { m1: [{ fileName: "a.csv", size: 20, mimeType: "text/csv" }] });
  assert.deepEqual(Object.keys(await store.get(["m1", "m2"])), ["m2"]);
  await store.putFiles("m3", [{ fileName: "b.pdf", size: 5, mimeType: "application/pdf" }]);
  assert.deepEqual(await store.getFiles(["m1", "m3"]), { m3: [{ fileName: "b.pdf", size: 5, mimeType: "application/pdf" }] }, "m1 is the oldest and dropped");
  assert.equal(storage.data.get("files-m1"), null);
});

import Fastify, { type FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import { MAX_UPLOAD_BYTES, readUploadPayload, uploadsRoutes, UPLOAD_RESULTS, uploadResultOf } from "../server/routes/uploads.ts";
import { metrics, resetMetrics } from "../server/metrics.ts";

const deferred = <T = void,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

/** The upload route with a stand-in host that stores nothing and says what it was given. */
async function uploadApp(options: { canHold?: (bytes: number) => boolean } = {}) {
  const registry = new UploadRegistry();
  const given: Array<{ size: number; name: string; mime: string; head: string }> = [];
  const app = Fastify();
  const ctx = {
    uploads: registry,
    manager: {
      agents: () => [{ hostId: "h1", id: "a1" }],
      connection: () => ({
        uploadFile: async (bytes: Uint8Array, name: string, mime: string) => {
          given.push({ size: bytes.byteLength, name, mime, head: Buffer.from(bytes.slice(0, 8)).toString() });
          return { type: "uploaded_file" as const, id: `upload_${given.length}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/h/uploads/upload_${given.length}/${name}` };
        },
      }),
    },
  };
  await uploadsRoutes(app, ctx as never, { canHold: options.canHold });
  return { app, registry, given };
}
const url = (q = "name=a.csv&type=text%2Fcsv", agent = "a1") => `/api/hosts/h1/agents/${agent}/upload?${q}`;
const bin = { "content-type": "application/octet-stream" };

test("an upload reaches the host whole, with a safe name, and can then be attached by id", async () => {
  const { app, registry, given } = await uploadApp();
  const body = Buffer.from("id,name\n1,Kim\n");
  const res = await app.inject({ method: "POST", url: url("name=..%2F..%2Fetc%2F%EB%AA%85%EB%8B%A8.csv&type=text%2Fcsv"), headers: bin, payload: body });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { id: "upload_1", fileName: "명단.csv", mimeType: "text/csv", size: body.length });
  assert.deepEqual(given[0], { size: body.length, name: "명단.csv", mime: "text/csv", head: "id,name\n" });
  assert.equal(registry.resolve("h1", "a1", ["upload_1"])[0].path.endsWith("명단.csv"), true);
  assert.throws(() => registry.resolve("h1", "other", ["upload_1"]), /다시 올려/);
});

test("a body that arrives in pieces without a length is read too", async () => {
  const { app, given } = await uploadApp();
  const pieces = Readable.from([Buffer.from("abc"), Buffer.from("def"), Buffer.from("ghi")]);
  const res = await app.inject({ method: "POST", url: url(), headers: bin, payload: pieces });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(given[0].size, 9);
});

test("empty files, unknown agents and files over the limit are refused before the host sees them", async () => {
  const { app, given } = await uploadApp();
  assert.equal((await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.alloc(0) })).statusCode, 400);
  assert.equal((await app.inject({ method: "POST", url: url(undefined, "nope"), headers: bin, payload: Buffer.from("x") })).statusCode, 404);
  const big = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.alloc(MAX_UPLOAD_BYTES + 1) });
  assert.equal(big.statusCode, 413);
  assert.match(big.json().message, /90MB/); // (index.ts turns this into {error})
  assert.equal(given.length, 0);
  assert.equal((await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.alloc(MAX_UPLOAD_BYTES) })).statusCode, 200, "exactly the limit is fine");
});

async function controlledUploadApp(
  uploadFile: (bytes: Uint8Array, name: string, mime: string) => Promise<any>,
  options: {
    onRequest?: (request: FastifyRequest) => void;
    onError?: (error: Error & { statusCode?: number; code?: string }) => void;
    canHold?: (bytes: number) => boolean;
  } = {},
) {
  const registry = new UploadRegistry();
  const app = Fastify();
  app.setErrorHandler((error: Error & { statusCode?: number; code?: string; detail?: unknown; name?: string }, _req, reply) => {
    options.onError?.(error);
    const status = error.name === "ZodError" ? 400 : error.statusCode ?? 500;
    void reply.code(status).send({ error: error.message, code: error.code ?? null, detail: error.detail ?? null });
  });
  if (options.onRequest) app.addHook("preHandler", async (request) => options.onRequest!(request));
  await uploadsRoutes(
    app,
    {
      uploads: registry,
      manager: {
        agents: () => [{ hostId: "h1", id: "a1" }],
        connection: () => ({ uploadFile }),
      },
    } as never,
    { canHold: options.canHold },
  );
  return { app, registry };
}

type UploadOutcomeCounts = Record<(typeof UPLOAD_RESULTS)[number], number>;
const uploadOutcomeCounts = () =>
  Object.fromEntries(UPLOAD_RESULTS.map((result) => [result, metrics.uploads.get({ result })])) as UploadOutcomeCounts;
const zeroOutcomes = (): UploadOutcomeCounts => Object.fromEntries(UPLOAD_RESULTS.map((result) => [result, 0])) as UploadOutcomeCounts;

const uploadGone = (error: Error & { code?: string }) => error.code === "upload_gone" && /찾을 수 없습니다/.test(error.message);

test("a failed host upload releases its slot and never leaves a partial file in the registry", async () => {
  let calls = 0;
  let fail = true;
  const { app, registry } = await controlledUploadApp(async (bytes, name, mime) => {
    calls++;
    if (fail) throw new Error("host refused the upload");
    return { type: "uploaded_file", id: "u9", fileName: name, mimeType: mime, size: bytes.byteLength, path: "/u9" };
  });
  try {
    const firstFail = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("one") });
    assert.equal(firstFail.statusCode, 500);
    assert.match(firstFail.json().error, /host refused the upload/);
    assert.equal((await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("two") })).statusCode, 500);
    assert.throws(() => registry.resolve("h1", "a1", ["u9"]), uploadGone, "nothing was registered for failed uploads");

    fail = false;
    const ok = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("three") });
    assert.equal(ok.statusCode, 200, "after two failures the next upload still has a free slot");
    assert.equal(calls, 3);
    assert.deepEqual(registry.resolve("h1", "a1", ["u9"]).map((f) => f.fileName), ["a.csv"]);
  } finally {
    await app.close();
  }
});

test("host upload 502/504 errors pass through the route error handler with stable codes", async () => {
  for (const [statusCode, code] of [
    [502, "upload_failed"],
    [504, "upload_timeout"],
  ] as const) {
    const { app } = await controlledUploadApp(async () => {
      throw Object.assign(new Error(`host error ${code}`), { statusCode, code });
    });
    try {
      const res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("x") });
      assert.equal(res.statusCode, statusCode);
      assert.equal(res.json().code, code);
      assert.match(res.json().error, new RegExp(code));
    } finally {
      await app.close();
    }
  }
});

test("more than two simultaneous uploads get 429 busy before buffering, unique ids register, and slots release", async () => {
  resetMetrics();
  const gates = Array.from({ length: 4 }, () => deferred<void>());
  const entered = Array.from({ length: 4 }, () => deferred<void>());
  let call = 0;
  let readAttempts = 0;
  const { app, registry } = await controlledUploadApp(async (bytes, name, mime) => {
    const index = call++;
    entered[index].resolve();
    await gates[index].promise;
    return { type: "uploaded_file", id: `u${index + 1}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/u${index + 1}` };
  });
  try {
    const first = app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("a") });
    const second = app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("b") });
    await Promise.all([entered[0].promise, entered[1].promise]);
    assert.equal(call, 2);
    // The busy check happens in the content-type parser, before the third body is buffered.
    const stream = new Readable({
      read() {
        readAttempts++;
        this.push(Buffer.from("c"));
        this.push(null);
      },
    });
    const third = await app.inject({ method: "POST", url: url(), headers: bin, payload: stream });
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().code, "busy");
    assert.equal(readAttempts, 0, "the rejected upload never reads its body");
    assert.equal(call, 2, "the third upload never reaches the host");
    gates[0].resolve();
    gates[1].resolve();
    const [res1, res2] = await Promise.all([first, second]);
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.notEqual(res1.json().id, res2.json().id);
    assert.deepEqual(registry.resolve("h1", "a1", [res1.json().id, res2.json().id]).map((f) => f.id).sort(), ["u1", "u2"]);

    const after = app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("d") });
    await entered[2].promise;
    gates[2].resolve();
    assert.equal((await after).statusCode, 200, "slots are released after both finish");
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 3, busy: 1 }, "each upload outcome is counted exactly once");
  } finally {
    gates.forEach((gate) => gate.resolve());
    await app.close();
    resetMetrics();
  }
});

test("simultaneous slow streaming uploads reserve slots before buffering; the third is refused without reading", async () => {
  resetMetrics();
  const started = [deferred<void>(), deferred<void>()];
  let readCount = 0;
  const slowStream = (index: number) => {
    let first = true;
    let ended = false;
    const stream = new Readable({
      read() {
        if (!first) return;
        first = false;
        readCount++;
        this.push(Buffer.from(`slow-${index}`));
        started[index].resolve();
      },
    });
    return {
      stream,
      finish: () => {
        if (ended) return;
        ended = true;
        stream.push(null);
      },
    };
  };
  const streams = [slowStream(0), slowStream(1)];
  const { app } = await controlledUploadApp(async (bytes, name, mime) => ({
    type: "uploaded_file",
    id: `slow${bytes.byteLength}`,
    fileName: name,
    mimeType: mime,
    size: bytes.byteLength,
    path: `/slow/${name}`,
  }));
  try {
    const first = app.inject({ method: "POST", url: url(), headers: bin, payload: streams[0].stream });
    const second = app.inject({ method: "POST", url: url(), headers: bin, payload: streams[1].stream });
    await Promise.all(started.map((entry) => entry.promise));
    assert.equal(readCount, 2, "both admitted streams started buffering, but neither has ended yet");
    let thirdReads = 0;
    const thirdStream = new Readable({
      read() {
        thirdReads++;
        this.push(Buffer.from("third"));
        this.push(null);
      },
    });
    const third = await app.inject({ method: "POST", url: url(), headers: bin, payload: thirdStream });
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().code, "busy");
    assert.equal(thirdReads, 0, "the third request is rejected before its body is read or buffered");
    assert.equal(metrics.uploads.get({ result: "busy" }), 1);
    streams.forEach((entry) => entry.finish());
    const [res1, res2] = await Promise.all([first, second]);
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 2, busy: 1 }, "no duplicate or leaked outcome counts");
  } finally {
    streams.forEach((entry) => entry.finish());
    await app.close();
    resetMetrics();
  }
});

test("three simultaneous streaming uploads reserve slots before buffering, so the third gets 429 without reading its body", async () => {
  let hostCalls = 0;
  const { app } = await controlledUploadApp(async (bytes, name, mime) => {
    const index = hostCalls++;
    return { type: "uploaded_file", id: `u${index + 1}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/u${index + 1}` };
  });
  const gated = () => {
    const started = deferred<void>();
    let stream!: Readable;
    stream = new Readable({
      read() {
        started.resolve();
      },
    });
    return {
      stream,
      started,
      finish: (text: string) => {
        stream.push(Buffer.from(text));
        stream.push(null);
      },
    };
  };
  try {
    const first = gated();
    const second = gated();
    const firstResponse = app.inject({ method: "POST", url: url(), headers: bin, payload: first.stream });
    const secondResponse = app.inject({ method: "POST", url: url(), headers: bin, payload: second.stream });
    await Promise.all([first.started.promise, second.started.promise]);
    assert.equal(hostCalls, 0, "both requests are still buffering their bodies");

    let thirdReads = 0;
    const thirdStream = new Readable({
      read() {
        thirdReads++;
        this.push(Buffer.from("c"));
        this.push(null);
      },
    });
    const third = await app.inject({ method: "POST", url: url(), headers: bin, payload: thirdStream });
    assert.equal(third.statusCode, 429);
    assert.equal(third.json().code, "busy");
    assert.equal(thirdReads, 0, "the third upload was rejected before reading its body");
    assert.equal(hostCalls, 0);

    first.finish("a");
    second.finish("b");
    const [res1, res2] = await Promise.all([firstResponse, secondResponse]);
    assert.equal(res1.statusCode, 200);
    assert.equal(res2.statusCode, 200);
    assert.equal(hostCalls, 2);

    const after = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("d") });
    assert.equal(after.statusCode, 200, "slots are released after the two buffered uploads complete");
    assert.equal(hostCalls, 3);
  } finally {
    await app.close();
  }
});

test("a body that ends before the announced content-length is refused before the host sees it", async () => {
  const { app, given } = await uploadApp();
  try {
    const stream = Readable.from([Buffer.from("abc")]);
    const res = await app.inject({ method: "POST", url: url(), headers: { ...bin, "content-length": "10" }, payload: stream });
    assert.equal(res.statusCode, 400);
    assert.equal(given.length, 0);
  } finally {
    await app.close();
  }
});

test("readUploadPayload normalizes stream errors with a cause and abort/close events", async () => {
  const cause = new Error("socket reset");
  const broken = new Readable({
    read() {
      this.destroy(cause);
    },
  });
  await assert.rejects(readUploadPayload(broken, undefined), (error: Error & { statusCode?: number; code?: string; cause?: unknown }) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "upload_aborted");
    assert.match(error.message, /파일을 받지 못했습니다: socket reset/);
    assert.equal(error.cause, cause);
    return true;
  });

  const aborted = new Readable({ read() {} });
  const pending = readUploadPayload(aborted, undefined);
  aborted.emit("aborted");
  await assert.rejects(pending, (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 400);
    assert.equal(error.code, "upload_aborted");
    assert.match(error.message, /연결이 끊어졌습니다/);
    return true;
  });

  const closed = new Readable({ read() {} });
  const closedPending = readUploadPayload(closed, undefined);
  closed.emit("close");
  await assert.rejects(closedPending, /파일을 받지 못했습니다/);
});

test("readUploadPayload enforces memory room for chunked and known-length bodies", async () => {
  await assert.rejects(readUploadPayload(Readable.from([Buffer.from("abcd")]), undefined, (bytes) => bytes < 4), (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, "upload_refused");
    assert.match(error.message, /메모리가 모자라/);
    return true;
  });
  let read = false;
  const unread = new Readable({
    read() {
      read = true;
      this.push(Buffer.from("x"));
      this.push(null);
    },
  });
  await assert.rejects(readUploadPayload(unread, "100", () => false), (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 503);
    assert.equal(error.code, "upload_refused");
    return true;
  });
  assert.equal(read, false, "known-length memory refusal happens before reading");
});

test("a stream error in the route becomes a 400 upload_aborted with the stable message", async () => {
  const abortedBefore = metrics.uploads.get({ result: "aborted" });
  const handled: Array<Error & { statusCode?: number; code?: string }> = [];
  const { app, registry } = await controlledUploadApp(
    async () => {
      throw new Error("should not reach host");
    },
    { onError: (error) => handled.push(error) },
  );
  try {
    const broken = new Readable({
      read() {
        setImmediate(() => this.destroy(new Error("boom")));
      },
    });
    // light-my-request destroys the injected response when its request stream errors; the route's
    // content-type parser still reports the normalized error to Fastify's error handler.
    await assert.rejects(app.inject({ method: "POST", url: url(), headers: bin, payload: broken }), /boom/);
    await new Promise((r) => setImmediate(r));
    assert.equal(handled.length, 1);
    assert.equal(handled[0].statusCode, 400);
    assert.equal(handled[0].code, "upload_aborted");
    assert.match(handled[0].message, /파일을 받지 못했습니다: boom/);
    assert.equal(metrics.uploads.get({ result: "aborted" }), abortedBefore + 1, "parser abort is counted once");
    assert.throws(() => registry.resolve("h1", "a1", ["anything"]), uploadGone);
  } finally {
    await app.close();
  }
});

test("a client abort after the body was parsed does not register the host upload, releases the slot, and logs late completion", async () => {
  const abortedBefore = metrics.uploads.get({ result: "aborted" });
  const okBefore = metrics.uploads.get({ result: "ok" });
  const gate = deferred<void>();
  const entered = deferred<void>();
  let call = 0;
  let raw: FastifyRequest["raw"] | null = null;
  const { app, registry } = await controlledUploadApp(
    async (bytes, name, mime) => {
      const index = ++call;
      if (index === 1) {
        entered.resolve();
        await gate.promise;
      }
      return { type: "uploaded_file", id: `late${index}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/late${index}` };
    },
    { onRequest: (request) => (raw = request.raw) },
  );
  try {
    const request = app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("abc") });
    await entered.promise;
    raw!.emit("aborted");
    const aborted = await request;
    assert.equal(aborted.statusCode, 400);
    assert.equal(aborted.json().code, "upload_aborted");
    assert.equal(metrics.uploads.get({ result: "aborted" }), abortedBefore + 1, "handler abort is counted once");
    assert.equal(metrics.uploads.get({ result: "ok" }), okBefore, "aborted host upload is not also counted as ok");
    gate.resolve();
    await new Promise((r) => setImmediate(r));
    assert.throws(() => registry.resolve("h1", "a1", ["late1"]), uploadGone, "late host completion was not registered");

    const next = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("ok") });
    assert.equal(next.statusCode, 200, "the slot was released after the abort");
    assert.equal(call, 2);
    assert.equal(metrics.uploads.get({ result: "ok" }), okBefore + 1);
  } finally {
    gate.resolve();
    await app.close();
  }
});


test("upload metrics count pre-route media-type, malformed JSON and body-limit errors exactly once", async () => {
  resetMetrics();
  let nextId = 0;
  const { app } = await controlledUploadApp(async (bytes, name, mime) => {
    nextId++;
    return { type: "uploaded_file", id: `p${nextId}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/p${nextId}` };
  });
  try {
    let res = await app.inject({ method: "POST", url: url(), headers: { "content-type": "multipart/form-data; boundary=x" }, payload: "--x--" });
    assert.equal(res.statusCode, 415);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), unsupported: 1 }, "multipart upload rejected before route is counted once");

    res = await app.inject({ method: "POST", url: url(), headers: { "content-type": "application/x-www-form-urlencoded" }, payload: "name=x" });
    assert.equal(res.statusCode, 415);
    assert.equal(metrics.uploads.get({ result: "unsupported" }), 2);

    res = await app.inject({ method: "POST", url: url(), headers: { "content-type": "application/json" }, payload: "{not json" });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), unsupported: 2, invalid: 1 }, "malformed JSON is counted as invalid once");

    res = await app.inject({ method: "POST", url: url(), headers: { "content-type": "application/json" }, payload: Buffer.alloc(1_100_000, "x") });
    assert.equal(res.statusCode, 413);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), unsupported: 2, invalid: 1, too_large: 1 }, "pre-route body limit is counted as too_large once");

    res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("ok") });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), unsupported: 2, invalid: 1, too_large: 1, ok: 1 }, "no double counting for normal uploads");
  } finally {
    await app.close();
    resetMetrics();
  }
});

test("upload metrics count every parser and route outcome exactly once with bounded labels", async () => {
  resetMetrics();
  let failHost = false;
  let nextId = 0;
  const { app } = await controlledUploadApp(async (bytes, name, mime) => {
    if (failHost) throw new Error("host failed");
    nextId++;
    return { type: "uploaded_file", id: `u${nextId}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/u${nextId}` };
  });
  try {
    let res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("one") });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1 });

    failHost = true;
    res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("two") });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1 }, "host failure counted once");

    res = await app.inject({ method: "POST", url: url(), headers: { "content-type": "application/json" }, payload: JSON.stringify({}) });
    assert.equal(res.statusCode, 415);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1 });

    res = await app.inject({ method: "POST", url: url("name="), headers: bin, payload: Buffer.from("x") });
    assert.equal(res.statusCode, 400);
    res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.alloc(0) });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1, invalid: 2 }, "Zod and empty-file validation counted");

    res = await app.inject({ method: "POST", url: url(undefined, "nope"), headers: bin, payload: Buffer.from("x") });
    assert.equal(res.statusCode, 404);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1, invalid: 2, not_found: 1 });

    let bigReads = 0;
    const bigStream = new Readable({
      read() {
        bigReads++;
        this.push(Buffer.from("x"));
        this.push(null);
      },
    });
    res = await app.inject({
      method: "POST",
      url: url(),
      headers: { ...bin, "content-length": String(MAX_UPLOAD_BYTES + 1) },
      payload: bigStream,
    });
    assert.equal(res.statusCode, 413);
    assert.equal(bigReads, 0, "oversized known-length body is refused before reading");
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1, invalid: 2, not_found: 1, too_large: 1 });

    res = await app.inject({
      method: "POST",
      url: url(),
      headers: { ...bin, "content-length": "10" },
      payload: Readable.from([Buffer.from("abc")]),
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1, invalid: 3, not_found: 1, too_large: 1 }, "truncated parser body counted once");

    const broken = new Readable({
      read() {
        setImmediate(() => this.destroy(new Error("boom")));
      },
    });
    await assert.rejects(app.inject({ method: "POST", url: url(), headers: bin, payload: broken }), /boom/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), ok: 1, host_error: 1, unsupported: 1, invalid: 3, not_found: 1, too_large: 1, aborted: 1 }, "parser stream error counted once");

    const rendered = `${metrics.uploads.render("hub_uploads_total", "help").join("\n")}\n`;
    for (const match of rendered.matchAll(/result="([^"]+)"/g)) {
      assert.ok((UPLOAD_RESULTS as readonly string[]).includes(match[1]), `bounded upload result label: ${match[1]}`);
    }
  } finally {
    await app.close();
    resetMetrics();
  }
});

test("upload metrics count parser memory refusal (503) once and release the admission slot", async () => {
  resetMetrics();
  let nextId = 0;
  const { app } = await controlledUploadApp(
    async (bytes, name, mime) => {
      nextId++;
      return { type: "uploaded_file", id: `u${nextId}`, fileName: name, mimeType: mime, size: bytes.byteLength, path: `/u${nextId}` };
    },
    { canHold: (bytes) => bytes <= 4 },
  );
  try {
    let res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("12345") });
    assert.equal(res.statusCode, 503);
    assert.equal(res.json().code, "upload_refused");
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), no_memory: 1 });
    res = await app.inject({ method: "POST", url: url(), headers: bin, payload: Buffer.from("1234") });
    assert.equal(res.statusCode, 200, "slot was released after parser refusal");
    assert.deepEqual(uploadOutcomeCounts(), { ...zeroOutcomes(), no_memory: 1, ok: 1 });
  } finally {
    await app.close();
    resetMetrics();
  }
});

test("uploadResultOf maps errors to bounded outcome labels", () => {
  const cases: Array<[Error & { statusCode?: number; code?: string; name?: string }, string]> = [
    [Object.assign(new Error(), { statusCode: 413, code: "upload_refused" }), "too_large"],
    [Object.assign(new Error(), { statusCode: 503, code: "upload_refused" }), "no_memory"],
    [Object.assign(new Error(), { statusCode: 503, code: "upload_failed" }), "host_error"],
    [Object.assign(new Error(), { statusCode: 429, code: "busy" }), "busy"],
    [Object.assign(new Error(), { statusCode: 400, code: "upload_aborted" }), "aborted"],
    [Object.assign(new Error(), { statusCode: 400, code: "upload_refused" }), "invalid"],
    [Object.assign(new Error(), { name: "ZodError" }), "invalid"],
    [Object.assign(new Error(), { statusCode: 404 }), "not_found"],
    [Object.assign(new Error(), { statusCode: 415 }), "unsupported"],
    [new Error("host failed"), "host_error"],
  ];
  for (const [error, expected] of cases) assert.equal(uploadResultOf(error), expected, error.message || error.name);
});
