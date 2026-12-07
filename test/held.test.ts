import { test } from "node:test";
import assert from "node:assert/strict";
import { HeldStore } from "../server/stores.ts";

test("held messages keep order, edit in place, and persist on every change", () => {
  const saves: unknown[] = [];
  const held = new HeldStore((items) => saves.push(JSON.parse(JSON.stringify(items))));
  held.load({});
  held.add("h1", "a1", "first");
  held.add("h1", "a1", "second");
  held.add("h2", "a9", "other host");
  const [one, two] = held.list("h1", "a1");
  assert.deepEqual([one.text, two.text], ["first", "second"]);
  assert.equal(held.edit("h1", "a1", two.id, "second, edited"), true);
  assert.equal(held.list("h1", "a1")[1].text, "second, edited");
  assert.equal(held.remove("h1", "a1", one.id), true);
  assert.equal(held.remove("h1", "a1", "missing"), false);
  assert.deepEqual(held.list("h1", "a1").map((q) => q.text), ["second, edited"]);
  held.forgetHost("h2");
  assert.deepEqual(held.list("h2", "a9"), []);
  assert.equal(saves.length, 6, "add×3, edit, remove, forget");

  const reloaded = new HeldStore(() => {});
  reloaded.load(saves.at(-1) as never);
  assert.deepEqual(reloaded.list("h1", "a1").map((q) => q.text), ["second, edited"], "survives a restart");
});

test("turn store keeps the last finished turn per agent and drops bad ranges", async () => {
  const { TurnStore } = await import("../server/stores.ts");
  let saved = 0;
  const t = new TurnStore(() => saved++);
  t.set("h", "a", { startedAt: "2026-12-07T10:00:00Z", endedAt: "2026-12-07T10:03:12Z" });
  t.set("h", "b", { startedAt: "2026-12-07T10:05:00Z", endedAt: "2026-12-07T10:04:00Z" });
  assert.deepEqual(t.get("h", "a"), { startedAt: "2026-12-07T10:00:00Z", endedAt: "2026-12-07T10:03:12Z" });
  assert.equal(t.get("h", "b"), null);
  assert.equal(saved, 1);
  t.forgetHost("h");
  assert.equal(t.get("h", "a"), null);
});

test("held messages keep their images and hand them over unchanged", async () => {
  const { HeldStore } = await import("../server/stores.ts");
  const s = new HeldStore(() => {});
  s.add("h", "a", "text only");
  s.add("h", "a", "with image", { images: [{ mimeType: "image/png", data: "AAAA" }], messageId: "m1" });
  const [one, two] = s.list("h", "a");
  assert.equal(one.images, undefined);
  assert.deepEqual(two.images, [{ mimeType: "image/png", data: "AAAA" }]);
  assert.equal(two.messageId, "m1");
});
