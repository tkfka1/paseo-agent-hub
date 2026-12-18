import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTrustProxy } from "../server/config.ts";

test("parseTrustProxy supports true/false and proxy address/CIDR lists and rejects numeric hop counts", () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy(""), false);
  assert.equal(parseTrustProxy("   "), false);
  assert.equal(parseTrustProxy("false"), false);
  assert.equal(parseTrustProxy(" true "), true);
  assert.deepEqual(parseTrustProxy("127.0.0.1"), ["127.0.0.1"]);
  assert.deepEqual(parseTrustProxy("127.0.0.1, 10.0.0.0/8"), ["127.0.0.1", "10.0.0.0/8"]);

  for (const value of ["0", "1", "2", "10", " 1 "]) {
    assert.throws(
      () => parseTrustProxy(value),
      {
        name: "RangeError",
        message: /HUB_TRUST_PROXY must be true, false, or a comma-separated list of proxy addresses\/CIDRs; numeric hop counts are not supported/,
      },
      `numeric hop count ${JSON.stringify(value)} must be rejected`,
    );
  }
});
