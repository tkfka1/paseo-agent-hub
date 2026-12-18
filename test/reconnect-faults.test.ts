import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { HostConnection } from "../server/hosts.ts";
import { HeldStore, TurnStore } from "../server/stores.ts";
import type { SavedHost } from "../server/store.ts";
import type { UploadedFile } from "../server/stores.ts";

type Status = { status: string; reason?: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>;
const deferred = <T = void,>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
};

const agentEntry = (id = "a1", status = "idle") => ({
  agent: { id, provider: "claude", status, cwd: "/tmp", createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-09T00:00:00Z" },
});
const workspaceEntry = (id = "w1") => ({ id, name: "work", workspaceDirectory: "/tmp" });

/** A fake daemon whose connect/directory reads and uploads can fail, hang or change password on demand. */
function fakeDaemon() {
  const d = {
    connects: [] as Array<"ok" | Error>,
    made: 0,
    closed: 0,
    listFails: 0,
    workspaceListFails: 0,
    nextAgentError: null as unknown,
    nextWorkspaceError: null as unknown,
    agentEntries: [] as Any[],
    workspaceEntries: [] as Any[],
    listCalls: 0,
    workspaceCalls: 0,
    connectHook: null as (() => Promise<void>) | null,
    agentListHook: null as (() => Promise<void>) | null,
    workspaceListHook: null as (() => Promise<void>) | null,
    releases: { status: 0, agents: 0, workspaces: 0 },
    subscriptions: { status: 0, agents: 0, workspaces: 0 },
    listeners: new Set<(s: Status) => void>(),
    agentSnapshots: new Set<(payload: { entries: Any[] }) => void>(),
    pushAgentSnapshot(entries: Any[]) {
      for (const notify of [...d.agentSnapshots]) notify({ entries });
    },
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
          if (d.connectHook) await d.connectHook();
          const next = d.connects.shift() ?? "ok";
          if (next !== "ok") throw next;
        },
        close: async () => void (d.closed += 1),
        getLastServerInfoMessage: () => ({ serverId: "srv1", hostname: "box", version: "0.20.2" }),
        subscribeConnectionStatus: (cb: (s: Status) => void) => {
          d.subscriptions.status += 1;
          d.listeners.add(cb);
          return () => {
            d.releases.status += 1;
            d.listeners.delete(cb);
          };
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
            d.listCalls += 1;
            if (d.agentListHook) await d.agentListHook();
            if (d.nextAgentError) {
              const error = d.nextAgentError;
              d.nextAgentError = null;
              throw error;
            }
            if (d.listFails > 0) {
              d.listFails -= 1;
              throw new Error("directory unavailable");
            }
            let listener: ((payload: { entries: Any[] }) => void) | undefined;
            return {
              entries: d.agentEntries,
              subscription: {
                subscribe: (handlers: Any) => {
                  d.subscriptions.agents += 1;
                  listener = handlers?.snapshot;
                  if (listener) d.agentSnapshots.add(listener);
                },
                release: () => {
                  d.releases.agents += 1;
                  if (listener) d.agentSnapshots.delete(listener);
                },
              },
            };
          },
        },
        workspaces: {
          list: async () => {
            d.workspaceCalls += 1;
            if (d.workspaceListHook) await d.workspaceListHook();
            if (d.nextWorkspaceError) {
              const error = d.nextWorkspaceError;
              d.nextWorkspaceError = null;
              throw error;
            }
            if (d.workspaceListFails > 0) {
              d.workspaceListFails -= 1;
              throw new Error("workspace directory unavailable");
            }
            return {
              entries: d.workspaceEntries,
              subscription: {
                subscribe: () => void (d.subscriptions.workspaces += 1),
                release: () => void (d.releases.workspaces += 1),
              },
            };
          },
        },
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
  for (let i = 0; i < 10; i++) {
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

test("repeated directory failures back off exponentially to 30s and reset after a successful directory/online", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.listFails = 8;
  const { c } = connection(d);
  c.start();
  await settle(t);
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    const before = d.made;
    let waited = 0;
    while (d.made === before && waited < 40_000) {
      t.mock.timers.tick(500);
      waited += 500;
      await settle(t);
    }
    delays.push(waited);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000]);
  assert.equal(d.closed, 7, "each failed directory attempt closes its client");
  await c.stop();
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 7, "stop clears the retry timer");

  // After a successful directory read resets attempt, a later first failure waits 1s again.
  d.listFails = 0;
  c.start();
  await settle(t);
  assert.equal(c.status, "online");
  const madeBeforeStop = d.made;
  await c.stop();
  d.listFails = 1;
  c.start();
  await settle(t);
  assert.equal(d.made, madeBeforeStop + 1);
  t.mock.timers.tick(999);
  await settle(t);
  assert.equal(d.made, madeBeforeStop + 1, "attempt reset after online means the next failure waits 1s");
  t.mock.timers.tick(1);
  await settle(t);
  assert.equal(c.status, "online");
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

test("a held message is sent exactly once after a same-client reconnect re-delivers an idle agent snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.agentEntries = [agentEntry("a1", "running")];
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "online");
  c.hold("a1", "held message");
  assert.equal(d.sent.length, 0, "the running agent leaves the message held");

  d.push({ status: "disconnected", reason: "Transport closed" });
  d.push({ status: "connecting" });
  d.push({ status: "connected" });
  assert.equal(c.status, "online");
  assert.equal(d.made, 1, "the SDK reconnects the same client");

  d.agentEntries = [agentEntry("a1", "idle")];
  d.pushAgentSnapshot(d.agentEntries);
  await settle(t);
  assert.deepEqual(d.sent.map((s) => [s.agentId, s.text]), [["a1", "held message"]]);
  d.pushAgentSnapshot(d.agentEntries);
  await settle(t);
  assert.equal(d.sent.length, 1, "a repeated snapshot does not duplicate the held message");
  await c.stop();
});

test("a host upload that hangs times out with the scaled 60s + 4s/MB timeout, and a late answer or rejection does not break the host", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  let late: { resolve: (answer: { file: UploadedFile | null; error: string | null }) => void; reject: (error: Error) => void } | null = null;
  d.upload = () => new Promise((resolve, reject) => (late = { resolve, reject }));
  const { c } = connection(d);
  c.start();
  await settle(t);

  const pending = c.uploadFile(new Uint8Array(10), "a.txt", "text/plain");
  const rejected = assert.rejects(pending, (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 504);
    assert.equal(error.code, "upload_timeout");
    return true;
  });
  const limit = 60_000 + Math.ceil(10 / 1_000_000) * 4_000;
  assert.equal(limit, 64_000);
  t.mock.timers.tick(limit - 1);
  await Promise.resolve();
  t.mock.timers.tick(1);
  await rejected;
  assert.equal(c.status, "online");

  late!.resolve({ file: { type: "uploaded_file", id: "late", fileName: "a.txt", mimeType: "text/plain", size: 10, path: "/late" }, error: null });
  await settle(t);
  assert.equal(c.status, "online");

  d.upload = () => new Promise((_resolve, reject) => (late = { resolve: () => {}, reject }));
  const timedOut = c.uploadFile(new Uint8Array(1), "c.txt", "text/plain");
  const timedOutRejected = assert.rejects(timedOut, (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 504);
    assert.equal(error.code, "upload_timeout");
    return true;
  });
  t.mock.timers.tick(60_000 + 4_000);
  await timedOutRejected;
  late!.reject(new Error("late disconnect"));
  await settle(t);
  assert.equal(c.status, "online", "a late upload rejection after timeout is consumed and does not change host state");

  // Larger files scale the timeout past 60s (5 MB -> +20s).
  d.upload = () => new Promise(() => {});
  const large = c.uploadFile(new Uint8Array(5_000_000), "big.bin", "application/octet-stream");
  const largeRejected = assert.rejects(large, (error: Error & { statusCode?: number; code?: string }) => {
    assert.equal(error.statusCode, 504);
    assert.equal(error.code, "upload_timeout");
    return true;
  });
  t.mock.timers.tick(79_999);
  await Promise.resolve();
  let settled = false;
  void large.then(
    () => (settled = true),
    () => (settled = true),
  );
  await Promise.resolve();
  assert.equal(settled, false, "large upload is still within its scaled timeout at 79.999s");
  t.mock.timers.tick(1);
  await largeRejected;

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

test("stop during connect closes the in-flight client and never resurrects online state or subscribes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  const gate = deferred<void>();
  d.connectHook = () => gate.promise;
  const { c, events } = connection(d);
  c.start();
  await settle(t);
  assert.equal(d.made, 1);
  const stopping = c.stop();
  gate.resolve();
  await stopping;
  await settle(t);
  assert.equal(d.closed, 1, "the stale client was closed once");
  assert.equal(c.status, "connecting");
  assert.notEqual(c.status, "online");
  assert.equal(d.subscriptions.status, 0, "no status subscription was registered after stop");
  assert.equal(d.listeners.size, 0);
  assert.ok(!events.some((e) => e.event === "host" && (e.payload as Any).status === "online"));
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1, "no retry after stop");
});

test("stop during directory reads applies no agents/workspaces and releases the subscriptions it fetched", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.agentEntries = [agentEntry()];
  d.workspaceEntries = [workspaceEntry()];
  const gate = deferred<void>();
  d.workspaceListHook = () => gate.promise;
  const { c, events } = connection(d);
  c.start();
  await settle(t);
  assert.equal(d.listCalls, 1);
  assert.equal(d.workspaceCalls, 1);
  assert.equal(c.agents.size, 0, "agents are not committed until both directory reads succeed");
  const stopping = c.stop();
  gate.resolve();
  await stopping;
  await settle(t);
  assert.equal(c.agents.size, 0);
  assert.equal(c.workspaces.size, 0);
  assert.equal(d.releases.agents, 1, "the agents subscription fetched during the stopped read is released");
  assert.equal(d.releases.workspaces, 1, "the workspaces subscription fetched during the stopped read is released");
  assert.equal(d.releases.status, 1, "the connection status subscription is released");
  assert.equal(d.listeners.size, 0);
  assert.equal(d.closed, 1);
  assert.equal(d.subscriptions.agents, 0);
  assert.equal(d.subscriptions.workspaces, 0);
  assert.ok(!events.some((e) => e.event === "agents" && (e.payload as Any).agents.length));
  assert.ok(!events.some((e) => e.event === "host" && (e.payload as Any).status === "online"));
});

test("a password change during the directory read tears down, leaks no subscriptions and never goes online", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.agentEntries = [agentEntry()];
  d.workspaceEntries = [workspaceEntry()];
  const gate = deferred<void>();
  d.workspaceListHook = () => gate.promise;
  const { c, events } = connection(d);
  c.start();
  await settle(t);
  assert.equal(d.workspaceCalls, 1);
  d.push({ status: "disconnected", reason: "Incorrect password" });
  await settle(t);
  assert.equal(c.status, "error");
  assert.equal(c.authFailure, "incorrect_password");
  assert.equal(d.closed, 1);
  gate.resolve();
  await settle(t);
  assert.equal(c.status, "error", "late directory results do not resurrect online state");
  assert.equal(c.authFailure, "incorrect_password");
  assert.equal(c.agents.size, 0);
  assert.equal(c.workspaces.size, 0);
  assert.equal(d.releases.status, 1);
  assert.equal(d.releases.agents, 1);
  assert.equal(d.releases.workspaces, 1);
  assert.equal(d.subscriptions.agents, 0);
  assert.equal(d.subscriptions.workspaces, 0);
  assert.equal(d.listeners.size, 0);
  assert.ok(!events.some((e) => e.event === "host" && (e.payload as Any).status === "online"));
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1, "no retry for a password error");
});

test("a workspaces.list failure applies no partial directory, releases the agents subscription and retries cleanly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.agentEntries = [agentEntry()];
  d.workspaceEntries = [workspaceEntry()];
  d.workspaceListFails = 1;
  const { c, events } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "error");
  assert.match(c.error ?? "", /workspace directory unavailable/);
  assert.equal(c.agents.size, 0, "no stale agents are left visible after the workspaces failure");
  assert.equal(c.workspaces.size, 0);
  assert.equal(d.releases.agents, 1, "the agents subscription from the failed attempt is released");
  assert.equal(d.closed, 1);
  assert.ok(!events.some((e) => e.event === "agents" && (e.payload as Any).agents.length), "partial agent list was never emitted");

  t.mock.timers.tick(1000);
  await settle(t);
  assert.equal(c.status, "online");
  assert.equal(c.agents.size, 1);
  assert.equal(c.workspaces.size, 1);
  assert.equal(d.subscriptions.agents, 1);
  assert.equal(d.subscriptions.workspaces, 1);
  await c.stop();
  assert.equal(c.agents.size, 0);
  assert.equal(c.workspaces.size, 0);
  assert.equal(d.releases.status, 2, "each connect attempt's status subscription is released once");
  assert.equal(d.releases.agents, 2, "each agents subscription is released once");
  assert.equal(d.releases.workspaces, 1);
  assert.equal(d.listeners.size, 0);
  assert.ok(events.some((e) => e.event === "agents" && (e.payload as Any).agents.length === 0), "stop emits an empty agents list");
  assert.ok(events.some((e) => e.event === "workspaces" && (e.payload as Any).workspaces.length === 0));
});

test("auth-shaped directory errors stop retrying and ask for the password", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.nextWorkspaceError = Object.assign(new Error("rejected"), { reason: "incorrect_password" });
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "error");
  assert.equal(c.authFailure, "incorrect_password");
  assert.equal(c.error, "비밀번호가 틀립니다.");
  assert.equal(d.closed, 1);
  assert.equal(d.releases.agents, 1);
  assert.equal(d.releases.status, 1);
  assert.equal(d.listeners.size, 0);
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1, "no retry for directory auth errors");
  await c.stop();
});

test("an auth-shaped agents.list error stops retrying and leaves no subscriptions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const d = fakeDaemon();
  d.nextAgentError = Object.assign(new Error("password required"), { reason: "password_required" });
  const { c } = connection(d);
  c.start();
  await settle(t);
  assert.equal(c.status, "error");
  assert.equal(c.authFailure, "password_required");
  assert.equal(c.error, "비밀번호가 필요합니다.");
  assert.equal(d.closed, 1);
  assert.equal(d.releases.status, 1);
  assert.equal(d.releases.agents, 0);
  assert.equal(d.releases.workspaces, 0);
  t.mock.timers.tick(120_000);
  await settle(t);
  assert.equal(d.made, 1);
  await c.stop();
});
