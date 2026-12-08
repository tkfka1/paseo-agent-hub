import assert from "node:assert/strict";
import { test } from "node:test";
import { fitSize, MAX_SIDE } from "../web/images.ts";

test("pictures are shrunk to the longest side, never enlarged", () => {
  assert.deepEqual(fitSize(4032, 3024), { width: 2048, height: 1536, scale: 2048 / 4032 });
  assert.deepEqual(fitSize(3024, 4032), { width: 1536, height: 2048, scale: 2048 / 4032 });
  assert.equal(fitSize(1000, 800).scale, 1);
  assert.equal(fitSize(MAX_SIDE, 10).scale, 1);
  assert.deepEqual(fitSize(4096, 1), { width: 2048, height: 1, scale: 0.5 }, "a thin strip keeps one pixel");
  assert.deepEqual(fitSize(0, 0), { width: 1, height: 1, scale: 1 });
});
