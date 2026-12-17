import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedOrigin } from "../server/origin.ts";

test("requests without Origin are left for token auth", () => {
  assert.equal(isAllowedOrigin({}, null), true);
  assert.equal(isAllowedOrigin({ host: "hub.example.com" }, "https://hub.example.com"), true);
});

test("same host is allowed and a different origin is refused", () => {
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com", host: "hub.example.com" }, null), true);
  assert.equal(isAllowedOrigin({ origin: "https://evil.example", host: "hub.example.com" }, null), false);
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com:8787", host: "hub.example.com:8787" }, null), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com", "x-forwarded-host": "hub.example.com, proxy.local" }, null), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, null), false, "no host header cannot be trusted");
  assert.equal(isAllowedOrigin({ origin: "null", host: "hub.example.com" }, null), false, "opaque origin is refused");
});

test("HUB_PUBLIC_URL, when set, is the only accepted origin", () => {
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com", host: "internal:8787" }, "https://hub.example.com"), true);
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com", host: "hub.example.com" }, "https://hub.example.com"), false, "scheme must match");
  assert.equal(isAllowedOrigin({ origin: "https://other.example", host: "other.example" }, "https://hub.example.com"), false);
});
