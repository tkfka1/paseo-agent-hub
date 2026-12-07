import { test } from "node:test";
import assert from "node:assert/strict";
import { auto, decode, encode, insertBeside, normalize, removeAt, resize } from "../web/layout.ts";

const E = (s: string, n: number) => encode(normalize(decode(s), n));

test("encode and decode round-trip, sizes included", () => {
  for (const s of ["0", "r(0,1)", "c(0,r(1,2))", "r:30:70(0,c(1,2))"]) assert.equal(encode(decode(s)!), s);
  assert.equal(decode("r(0,"), null);
  assert.equal(decode("x(0)"), null);
});

test("automatic layout: up to three side by side, then rows", () => {
  assert.equal(encode(auto(1)), "0");
  assert.equal(encode(auto(3)), "r(0,1,2)");
  assert.equal(encode(auto(4)), "c(r(0,1),r(2,3))");
  assert.equal(encode(auto(5)), "c(r(0,1,2),r(3,4))");
});

test("normalize drops unknown panes, adds missing ones, collapses splits", () => {
  assert.equal(encode(normalize(decode("r(0,5)"), 2)), "r(0,1)");
  assert.equal(encode(normalize(decode("c(0)"), 1)), "0");
  assert.equal(encode(normalize(decode("r(0,r(1,2))"), 3)), "r:50:25:25(0,1,2)", "same direction merges, keeping sizes");
  assert.equal(encode(normalize(null, 2)), "r(0,1)");
});

test("insert beside: splits in the drop direction, joins a same-direction parent", () => {
  assert.equal(encode(insertBeside(decode("0")!, 0, 1, "bottom")), "c(0,1)");
  assert.equal(encode(insertBeside(decode("r(0,1)")!, 1, 2, "top")), "r(0,c(2,1))");
  assert.equal(encode(insertBeside(decode("r(0,1)")!, 0, 2, "right")), "r(0,2,1)");
  assert.equal(encode(insertBeside(decode("r:40:60(0,1)")!, 1, 2, "right")), "r:40:30:30(0,1,2)");
});

test("remove renumbers and collapses", () => {
  assert.equal(encode(removeAt(decode("r(0,c(1,2))")!, 1)!), "r(0,1)");
  assert.equal(encode(removeAt(decode("c(0,1)")!, 0)!), "0");
  assert.equal(removeAt(decode("0")!, 0), null);
});

test("resize one split by path", () => {
  assert.equal(encode(resize(decode("r(0,c(1,2))")!, [1], [25, 75])), "r(0,c:25:75(1,2))");
  assert.equal(E("r:50:50(0,1)", 2), "r(0,1)", "even sizes are dropped");
});
