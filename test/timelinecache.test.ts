import { test } from "node:test";
import assert from "node:assert/strict";
import { TimelineCache, signature } from "../server/timelineCache.ts";

function fakeHub() {
  const views = new Map<string, any>();
  let reads = 0;
  let duringRead: (() => void) | null = null;
  const manager: any = {
    on() {},
    agents: () => [...views.values()],
    api: () => ({
      agents: {
        ref: (id: string) => ({
          timeline: {
            refetch: async () => {
              reads++;
              duringRead?.();
              return { entries: [{ seqStart: 1, item: { type: "assistant_message", text: `hello ${id} ${reads}` } }], hasOlder: false };
            },
          },
        }),
      },
    }),
  };
  const boards: any = { get: () => ({ favorites: [] }) };
  const view = (id: string, patch: any = {}) => views.set(id, { hostId: "h", id, status: "idle", updatedAt: "t1", lastUserMessageAt: null, preview: null, archivedAt: null, parentAgentId: null, ...patch });
  return { cache: new TimelineCache(manager, boards), view, views, reads: () => reads, onRead: (fn: (() => void) | null) => (duringRead = fn) };
}

test("timeline cache: served only while the agent is idle and unchanged", async () => {
  const hub = fakeHub();
  hub.view("a");
  assert.equal(hub.cache.get("h", "a"), undefined, "nothing cached yet");
  const page = await hub.cache.read("h", "a");
  assert.equal(hub.reads(), 1);
  assert.equal(hub.cache.get("h", "a"), page, "same agent, nothing changed: from memory");
  hub.view("a", { updatedAt: "t2" });
  assert.equal(hub.cache.get("h", "a"), undefined, "the agent moved on");
  await hub.cache.read("h", "a");
  hub.view("a", { updatedAt: "t2", status: "running" });
  assert.equal(hub.cache.get("h", "a"), undefined, "never while it is running");
  assert.ok(signature({ updatedAt: "x", lastUserMessageAt: null, status: "idle", preview: { role: "assistant", text: "ab", at: "p" } }).includes("|2"));
});

test("timeline cache: a page read while the agent changed is not kept", async () => {
  const hub = fakeHub();
  hub.view("b");
  hub.onRead(() => hub.view("b", { updatedAt: "t9" }));
  await hub.cache.read("h", "b");
  hub.onRead(null);
  assert.equal(hub.cache.get("h", "b"), undefined);
  assert.equal(hub.cache.stats().pages, 0);
});

test("timeline cache: at most 40 pages, least recently used goes first", async () => {
  const hub = fakeHub();
  for (let i = 0; i < 45; i++) {
    hub.view(`x${i}`);
    await hub.cache.read("h", `x${i}`);
  }
  assert.equal(hub.cache.stats().pages, 40);
  assert.equal(hub.cache.get("h", "x0"), undefined);
  assert.ok(hub.cache.get("h", "x44"));
});
