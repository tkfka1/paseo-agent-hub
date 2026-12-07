import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

// Every call the web client makes must have a server route (a route once went missing in a refactor).
test("each API call in web/api.ts has a server route", () => {
  const client = readFileSync(new URL("../web/api.ts", import.meta.url), "utf8");
  const dir = new URL("../server/routes/", import.meta.url);
  const server = [readFileSync(new URL("../server/index.ts", import.meta.url), "utf8"), ...readdirSync(dir).map((f) => readFileSync(new URL(f, dir), "utf8"))].join("\n");
  const norm = (p: string) =>
    p
      .replace(/\$\{agentPath\([^)]*\)\}/g, "/api/hosts/:p/agents/:p")
      .replace(/\$\{[^}]*\?[^}]*\}$/g, "") // trailing optional query string
      .replace(/\$\{[^}]*\}/g, ":p")
      .replace(/:[A-Za-z]+/g, ":p")
      .split("?")[0];
  const routes = new Set([...server.matchAll(/app\.(get|post|put|patch|delete)\("([^"]+)"/g)].map((m) => `${m[1].toUpperCase()} ${norm(m[2])}`));
  const calls = [...client.matchAll(/request<[^(]*\("(GET|POST|PUT|PATCH|DELETE)",\s*(?:`([^`]+)`|"([^"]+)")/g)].map((m) => `${m[1]} ${norm(m[2] ?? m[3])}`);
  assert.ok(calls.length > 40, `found ${calls.length} calls`);
  const missing = [...new Set(calls)].filter((c) => !routes.has(c));
  assert.deepEqual(missing, []);
});
