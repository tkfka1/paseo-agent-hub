import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { HostConnection } from "../server/hosts.ts";
import { HeldStore, TurnStore } from "../server/stores.ts";
import type { SavedHost } from "../server/store.ts";
import type { UploadedFile } from "../server/stores.ts";

type Status = { status: string; reason?: string };

/** A fake daemon whose directory read and uploads can fail or hang on demand. */
function fakeDaemon() {
  const d = {
    connects: [] as Array<"ok" | Error>,
    made: 0,
    closed: 0,
    listFails: 0,
    listeners: new Set<(s: Status) => void>(),
    sent: [] as Array<{ generation: number; agentId: string; text: string }>,
    failNextSend: false,
    upload: async (_options: { fileName: string; mimeType: string; bytes: Uint8Array }): Promise<{ file: UploadedFile | null; error: string | null }> => ({
      file: { type: "uploaded_file", id: "u1", fileName: _options.fileName, mimeType: _options.mimeType, size: _options.bytes.byteLength, path: `/h/uploads/u1/${_options.fileName}` },
      error: null,
    }),
    push(s: Status) {
      for (const l of [...d.listeners]) l(s);
    },
    client() {
      d.made += 1;
      const generation = d.made;
      return {
        connect: async () => {
          const next = d.connects.shift() ?? "ok";
          if (next !== "ok") throw next;
        },
        close: async () => void (d.closed += 1),
        getLastServerInfoMessage: () => ({ serverId: "srv1", hostname: "box", version: "0.20.2" }),
        subscribeConnectionStatus: (cb: (s: Status) => void) => {
          d.listeners.add(cb);
          return () => d.listeners.delete(cb);
        },
        sendAgentMessage: async (agentId: string, text: string) => {
          if (d.failNextSend) {
            d.failNextSend = false;
            throw new Error("socket closed");
          }
          d.sent.push({ generation, agentId, text });
          return { deliveryStatus: "sent" };
        },
        uploadFile: (options: { fileName: string; mimeType: string; bytes: Uint8Array }) => d.upload(options),
      } as never;
    },
    api() {
      return {
        agents: {
          list: async () => {
            if (d.listFails > 0) {
              d.listFails -= 1;
              throw new Error("directory unavailable");
            }
            return { entries: [], subscription: { subscribe: () => {}, release: () => {} } };
          },
        },
        workspaces: { list: async () => ({ entries: [], subscription: { subscribe: () => {}, release: () => {} } }) },
      } as never;
    },
  };
  return d;
}

function connection(d: ReturnType<typeof fakeDaemon>) {
  const saved: SavedHost = { id: "h1", label: "집", enabled: true, connection: "127.0.0.1:6767", createdAt: "2026-12-09T00:00:00Z" };
  const events: Array<{ event: string; payload: unknown }> = [];
  const c = new HostConnection(saved, (event, payload) => events.push({ event, payload }), new HeldStore(() => {}), new TurnStore(() => {}), {
    client: () => d.client(),
    api: () => d.api(),
  });
  return { c, events };
}

const settle = async (_t?: TestContext) => {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await new Promise<void>((r) => setImmediate(r));
  }
};

test("a failed first directory read closes the client and retries with backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.listFails = 1;
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "error");
  assert.match(c.error ?? "", /directory unavailable/);
  assert.equal(d.made, 1);
  assert.equal(d.closed, 1, "the half-ready client is closed before retrying");

  t.mock.timers.tick(999);
  await settle(t);
  assert.equal(d.made, 1, "first retry waits 1s");
  t.mock.timers.tick(1);
  await settle(t);
  assert.equal(d.made, 2);
  assert.equal(c.status, "online");
  assert.equal(c.error, null);
  await c.stop();
});

test("a failed send propagates without silent retry, and the next send after reconnect works", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "online");

  d.failNextSend = true;
  await assert.rejects(c.send("a1", "one", {}), /socket closed/);
  assert.equal(d.sent.length, 0, "the hub does not silently resend a failed message");

  d.push({ status: "disconnected", reason: "Transport closed" });
  d.push({ status: "connecting" });
  d.push({ status: "connected" });
  assert.equal(c.status, "online");
  await c.send("a1", "one", {});
  assert.deepEqual(d.sent.map((s) => [s.agentId, s.text]), [["a1", "one"]]);
  assert.equal(d.made, 1, "the SDK reconnects on the same client");
  await c.stop();
});

test("a host upload that hangs times out with 504, and a late answer does not break the host", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  let late: ((answer: { file: UploadedFile | null; error: string | null }) => void) | null = null;
  d.upload = () => new Promise((resolve) => (late = resolve));
  const { c } = connection(d);
  c.start();
  await settle(t);

  const pending = c.uploadFile(new Uint8Array(10), "a.txt", "text/plain");
  const rejected = assert.rejects(pending, (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 504);
    assert.equal(error.code, "upload_timeout");
    return true;
  });
  t.mock.timers.tick(60_000 + Math.ceil(10 / 1_000_000) * 4_000);
  await rejected;
  assert.equal(c.status, "online");

  late!({ file: { type: "uploaded_file", id: "late", fileName: "a.txt", mimeType: "text/plain", size: 10, path: "/late" }, error: null });
  await settle(t);
  assert.equal(c.status, "online");

  d.upload = async (options) => ({ file: { type: "uploaded_file", id: "u2", fileName: options.fileName, mimeType: options.mimeType, size: options.bytes.byteLength, path: "/u2" }, error: null });
  const got = await c.uploadFile(new Uint8Array(1), "b.txt", "text/plain");
  assert.equal(got.id, "u2");
  await c.stop();
});

test("a host upload that answers with an error surfaces 502 upload_failed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.upload = async () => ({ file: null, error: "disk full" });
  const { c } = connection(d);
  c.start();
  await settle(t);
  await assert.rejects(c.uploadFile(new Uint8Array(1), "a.txt", "text/plain"), (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.code, "upload_failed");
    assert.match(error.message, /disk full/);
    return true;
  });
  await c.stop();
});
