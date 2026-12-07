import { test } from "node:test";
import assert from "node:assert/strict";
import { HeldStore } from "../server/hosts.ts";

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
