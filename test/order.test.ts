import { test } from "node:test";
import assert from "node:assert/strict";
import { dropIndex } from "../web/order.ts";

// Four cards 100px tall at 100, 210, 320, 430; the list shows 100..400 (the fourth is scrolled out).
const cards = ["a", "b", "c", "d"].map((key, i) => ({ key, top: 100 + i * 110, bottom: 200 + i * 110 }));
const list = { top: 100, bottom: 400 };

test("above the list (box header) puts it first, below it last", () => {
  assert.deepEqual(dropIndex(cards, "c", 50, list), { keys: ["a", "b", "d"], at: 0 });
  assert.deepEqual(dropIndex(cards, "a", 450, list), { keys: ["b", "c", "d"], at: 3 });
});

test("between visible cards by the pointer's height", () => {
  assert.equal(dropIndex(cards, "d", 120, list).at, 0, "top half of a");
  assert.equal(dropIndex(cards, "d", 180, list).at, 1, "bottom half of a -> before b");
  assert.equal(dropIndex(cards, "a", 330, list).at, 1, "top half of c, with a taken out");
});

test("cards scrolled out of view are ignored", () => {
  assert.equal(dropIndex(cards, "b", 395, list).at, 3, "past the last visible card goes last, not before the hidden one");
});

test("no list rendered (empty box) puts it first", () => {
  assert.deepEqual(dropIndex([], "x", 300, null), { keys: [], at: 0 });
});
