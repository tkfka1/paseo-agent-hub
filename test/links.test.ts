import { test } from "node:test";
import assert from "node:assert/strict";
import { trimUrl } from "../web/components/Markdown.tsx";

test("bare URLs drop trailing punctuation and unmatched parentheses, keep balanced ones", () => {
  assert.equal(trimUrl("https://example.com/a."), "https://example.com/a");
  assert.equal(trimUrl("https://example.com/a),"), "https://example.com/a");
  assert.equal(trimUrl("https://en.wikipedia.org/wiki/Foo_(bar)"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(trimUrl("https://example.com/?q=1&x=2"), "https://example.com/?q=1&x=2");
});
