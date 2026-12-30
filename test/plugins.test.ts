import assert from "node:assert/strict";
import test from "node:test";
import { HostConnection } from "../server/hosts.ts";
import { HeldStore, TurnStore } from "../server/stores.ts";
import type { SavedHost } from "../server/store.ts";

function connection(client: unknown) {
  const saved: SavedHost = { id: "h1", label: "집", enabled: true, connection: "127.0.0.1:6767", createdAt: "2026-12-09T00:00:00Z" };
  const c = new HostConnection(saved, () => {}, new HeldStore(() => {}), new TurnStore(() => {}));
  (c as any).client = client;
  return c;
}

test("plugins are listed with their state, and an old Paseo is reported as unsupported", async () => {
  const c = connection({ listPlugins: async () => [{ id: "zai-usage-source", name: "z.ai", enabled: true, status: "running", path: "/x", source: "git" }, { id: "mine", enabled: false, status: "disabled", path: "/y", error: "boom" }] });
  const r = await c.plugins();
  assert.equal(r.unsupported, false);
  assert.deepEqual(r.plugins.map((p) => [p.id, p.enabled, p.status, p.error]), [["zai-usage-source", true, "running", null], ["mine", false, "disabled", "boom"]]);
  assert.equal((await connection({}).plugins()).unsupported, true);
  const old = connection({ listPlugins: async () => { throw new Error("Unknown request type plugin.list.request"); } });
  assert.equal((await old.plugins()).unsupported, true);
});

test("enable, disable and reload call the host; logs are trimmed", async () => {
  const calls: string[] = [];
  const c = connection({
    enablePlugin: async (id: string) => void calls.push(`enable ${id}`),
    disablePlugin: async (id: string) => void calls.push(`disable ${id}`),
    reloadPlugin: async (id: string) => void calls.push(`reload ${id}`),
    getPluginLogs: async () => Array.from({ length: 300 }, (_, i) => ({ sequence: i, timestamp: "2026-12-30T00:00:00.000Z", stream: "stdout", message: `line ${i}` })),
  });
  await c.managePlugin("p", "enable");
  await c.managePlugin("p", "disable");
  await c.managePlugin("p", "reload");
  assert.deepEqual(calls, ["enable p", "disable p", "reload p"]);
  const logs = await c.pluginLogs("p");
  assert.equal(logs.length, 200);
  assert.equal(logs.at(-1)!.message, "line 299");
});
