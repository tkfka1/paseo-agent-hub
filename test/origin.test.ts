import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedOrigin, parseOrigin, parsePublicUrl, requestHostOf } from "../server/origin.ts";

const request = (protocol: string | undefined, host: string | undefined) => ({ protocol, host });

test("parseOrigin accepts only exact http(s) origins and normalizes them", () => {
  const valid: Array<[string, string]> = [
    ["https://hub.example.com", "https://hub.example.com"],
    ["HTTPS://HUB.EXAMPLE.COM", "https://hub.example.com"],
    ["http://hub.example.com:80", "http://hub.example.com"],
    ["https://hub.example.com:443", "https://hub.example.com"],
    ["http://hub.example.com:8787", "http://hub.example.com:8787"],
    ["https://hub.example.com:8443", "https://hub.example.com:8443"],
    ["https://hub.example.com.", "https://hub.example.com"],
    ["https://hub.example.com.:443", "https://hub.example.com"],
    ["https://[::1]:8787", "https://[::1]:8787"],
    ["https://[0:0:0:0:0:0:0:1]:443", "https://[::1]"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://XN--BCHER-KVA.example", "https://xn--bcher-kva.example"],
  ];
  for (const [input, expected] of valid) assert.equal(parseOrigin(input), expected, input);

  const invalid: unknown[] = [
    undefined,
    null,
    "",
    " ",
    "null",
    ["https://hub.example.com"],
    "file://hub.example.com",
    "ftp://hub.example.com",
    "ws://hub.example.com",
    "//hub.example.com",
    "hub.example.com",
    "https://hub.example.com/path",
    "https://hub.example.com/",
    "https://hub.example.com//",
    "https://user:pass@hub.example.com",
    "https://user@hub.example.com",
    "https://hub.example.com?x=1",
    "https://hub.example.com?",
    "https://hub.example.com#x",
    "https://hub.example.com#",
    "https://hub.example.com\\path",
    "https://hub.example.com, https://evil.example",
    " https://hub.example.com",
    "https://hub.example.com ",
    "https://hub.example.com\n",
    "https://hub..example.com",
    "https://example.com..",
    "https://.example.com",
    "https://hub.example.com:",
  ];
  for (const input of invalid) assert.equal(parseOrigin(input), null, `invalid origin ${JSON.stringify(input)}`);
});

test("parsePublicUrl trims, removes one trailing slash, normalizes ports and fails fast on invalid values", () => {
  const valid: Array<[string | undefined, string | null]> = [
    [undefined, null],
    ["", null],
    ["   ", null],
    ["https://hub.example.com", "https://hub.example.com"],
    ["  HTTPS://Hub.Example.com:443/  ", "https://hub.example.com"],
    ["http://hub.example.com:80", "http://hub.example.com"],
    ["https://hub.example.com.", "https://hub.example.com"],
    ["https://bücher.example", "https://xn--bcher-kva.example"],
    ["https://[::1]:8787", "https://[::1]:8787"],
    ["https://[0:0:0:0:0:0:0:1]:443/", "https://[::1]"],
  ];
  for (const [input, expected] of valid) assert.equal(parsePublicUrl(input), expected, JSON.stringify(input));

  const invalid = [
    "hub.example.com",
    "//hub.example.com",
    "ftp://hub.example.com",
    "file://hub.example.com",
    "https://hub.example.com/path",
    "https://hub.example.com/path/",
    "https://hub.example.com//",
    "https://user:pass@hub.example.com",
    "https://hub.example.com?x=1",
    "https://hub.example.com/?x=1",
    "https://hub.example.com#x",
    "https://hub.example.com, https://other.example",
    "https://hub..example.com",
  ];
  for (const input of invalid) {
    assert.throws(() => parsePublicUrl(input), /HUB_PUBLIC_URL must be an http\(s\) origin only/, input);
  }
});

test("requests without Origin are left for token auth, while empty/malformed/multiple Origin is refused", () => {
  assert.equal(isAllowedOrigin({}, request("http", "hub.example.com")), true);
  assert.equal(isAllowedOrigin({ host: "hub.example.com" }, request(undefined, undefined), "https://hub.example.com"), true);

  const invalidOrigins: Array<string | string[]> = [
    "",
    " ",
    "null",
    "https://hub.example.com/",
    "https://hub.example.com/path",
    "https://user:pass@hub.example.com",
    "https://hub.example.com?x=1",
    "https://hub.example.com#x",
    " https://hub.example.com",
    "https://hub.example.com ",
    "file://hub.example.com",
    "ftp://hub.example.com",
    "https://hub.example.com, https://hub.example.com",
    ["https://hub.example.com", "https://hub.example.com"],
  ];
  for (const origin of invalidOrigins) {
    assert.equal(
      isAllowedOrigin({ origin }, request("https", "hub.example.com")),
      false,
      `header Origin ${JSON.stringify(origin)} must be refused`,
    );
  }
});

test("same-origin compares trust-aware protocol and host with scheme, port, trailing-dot and IPv6 normalization", () => {
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "hub.example.com")), true);
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com:8787" }, request("http", "hub.example.com:8787")), true);
  assert.equal(isAllowedOrigin({ origin: "https://evil.example" }, request("https", "hub.example.com")), false);

  // Scheme is enforced without HUB_PUBLIC_URL.
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com" }, request("https", "hub.example.com")), false, "http Origin on https request");
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("http", "hub.example.com")), false, "https Origin on http request");
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request(undefined, "hub.example.com")), false, "missing protocol");
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("ftp", "hub.example.com")), false, "non-http protocol");

  // Default and explicit ports normalize identically; non-default ports must match.
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com:80" }, request("http", "hub.example.com")), true);
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com" }, request("http", "hub.example.com:80")), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com:443" }, request("https", "hub.example.com")), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "hub.example.com:443")), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "hub.example.com:80")), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com:8443" }, request("https", "hub.example.com:443")), false);

  // Trailing dot, case, IDN and IPv6 forms normalize consistently.
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com." }, request("https", "hub.example.com")), true);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "hub.example.com.")), true);
  assert.equal(isAllowedOrigin({ origin: "HTTPS://HUB.EXAMPLE.COM" }, request("https", "Hub.Example.Com")), true);
  assert.equal(isAllowedOrigin({ origin: "https://bücher.example" }, request("https", "xn--bcher-kva.example")), true);
  assert.equal(isAllowedOrigin({ origin: "https://xn--bcher-kva.example" }, request("https", "BÜCHER.example")), true);
  assert.equal(isAllowedOrigin({ origin: "https://[0:0:0:0:0:0:0:1]:8787" }, request("https", "[::1]:8787")), true);
  assert.equal(isAllowedOrigin({ origin: "https://[::1]:443" }, request("https", "[::1]")), true);
  assert.equal(isAllowedOrigin({ origin: "https://[::2]:8787" }, request("https", "[::1]:8787")), false);

  // Missing or malformed request host is never trusted.
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", undefined)), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "")), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", " ")), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "evil.example/hub.example.com")), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "hub.example.com, evil.example")), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("https", "user@hub.example.com")), false);
});

test("requestHostOf falls back to Host when Fastify host is blank and rejects array values", () => {
  assert.equal(requestHostOf({ host: "hub.example.com:8787", headers: { host: "ignored" } }), "hub.example.com:8787");
  assert.equal(requestHostOf({ host: "", headers: { host: "hub.example.com" } }), "hub.example.com");
  assert.equal(requestHostOf({ host: "   ", headers: { host: "hub.example.com" } }), "hub.example.com");
  assert.equal(requestHostOf({ host: ["evil.example", "hub.example.com"], headers: { host: ["evil.example"] } }), "");
  assert.equal(requestHostOf({ host: undefined, headers: {} }), "");
});

test("HUB_PUBLIC_URL, when set, is the only accepted normalized origin and ignores internal request Host", () => {
  const publicOrigin = parsePublicUrl("HTTPS://Hub.Example.com:443/");
  assert.equal(publicOrigin, "https://hub.example.com");
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com", host: "internal:8787" }, request("http", "internal:8787"), publicOrigin), true);
  assert.equal(isAllowedOrigin({ origin: "HTTPS://HUB.EXAMPLE.COM.:443" }, request(undefined, undefined), publicOrigin), true);
  assert.equal(isAllowedOrigin({ origin: "http://hub.example.com", host: "hub.example.com" }, request("http", "hub.example.com"), publicOrigin), false, "scheme must match");
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com:8443" }, request("https", "hub.example.com:8443"), publicOrigin), false, "port must match");
  assert.equal(isAllowedOrigin({ origin: "https://other.example", host: "other.example" }, request("https", "other.example"), publicOrigin), false);
  assert.equal(isAllowedOrigin({ origin: "file://hub.example.com" }, request("https", "hub.example.com"), publicOrigin), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com/path" }, request("https", "hub.example.com"), publicOrigin), false);
  assert.equal(isAllowedOrigin({ origin: "https://hub.example.com" }, request("http", "hub.example.com"), "not-an-origin"), false, "invalid configured origin fails closed");
});
