import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("CodeQL workflow pins verified commit SHAs, persists no credentials and scopes permissions", () => {
  const workflow = read(".github/workflows/codeql.yml");
  const uses = [...workflow.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length >= 3);
  for (const action of uses) assert.match(action, /@[0-9a-f]{40}$/, `${action} must be pinned to a full commit SHA`);
  assert.ok(uses.some((action) => action.startsWith("actions/checkout@11d5960a326750d5838078e36cf38b85af677262")));
  const init = uses.find((action) => action.startsWith("github/codeql-action/init@"));
  const analyze = uses.find((action) => action.startsWith("github/codeql-action/analyze@"));
  assert.ok(init && analyze);
  assert.equal(init.split("@")[1], analyze.split("@")[1], "init and analyze use the same upstream commit");
  assert.match(workflow, /persist-credentials:\s*false/);
  assert.match(workflow, /\nconcurrency:\n/);
  const [topLevel, jobs] = workflow.split(/\njobs:\n/);
  assert.match(topLevel, /\npermissions:\n  contents: read/);
  assert.doesNotMatch(topLevel, /security-events:\s*write/, "write permission is scoped to the analyze job");
  assert.match(jobs, /permissions:\n      actions: read\n      contents: read\n      security-events: write/);
  assert.match(
    jobs,
    /if:.*github\.event_name != 'pull_request'.*github\.event\.pull_request\.head\.repo\.full_name == github\.repository.*github\.actor != 'dependabot\[bot\]'/,
    "fork and Dependabot PRs with read-only tokens skip the upload-capable CodeQL job",
  );
  assert.doesNotMatch(workflow, /@v\d+\b/, "no mutable action tags");
});

test("deploy alerts stay in sync with MONITORING canonical rules and use bounded labels", () => {
  const alerts = read("deploy/alerts.example.yml");
  const monitoring = read("docs/robustness/MONITORING.md");
  const block = /## 알림 규칙 예시\n\n```yaml\n([\s\S]*?)```/.exec(monitoring)?.[1];
  assert.ok(block, "MONITORING.md has the canonical alert block");
  const canonical = block.slice(block.indexOf("groups:\n"));
  const deployRules = alerts.slice(alerts.indexOf("groups:\n"));
  assert.equal(deployRules.trim(), canonical.trim(), "deploy/alerts.example.yml matches MONITORING.md");

  const blocks = canonical.split(/\n      - alert:/).slice(1);
  assert.ok(blocks.length >= 7);
  for (const ruleBlock of blocks) {
    assert.match(ruleBlock, /labels:\s*\{\s*severity:\s*(critical|warning)\s*\}/, "every alert has severity");
    assert.match(ruleBlock, /job="(?:paseo-agent-hub|blackbox-hub-readyz)"/, "every alert filters by expected job");
  }
  const upload = blocks.find((block) => block.startsWith(" AgentHubUploadFailures"))!;
  assert.match(upload, /hub_uploads_total\{job="paseo-agent-hub",result!="ok"\}/);
  assert.match(upload, /for: 5m/);
  assert.doesNotMatch(canonical, /result="error"/, "upload alert uses real bounded result labels");
  assert.match(canonical, /hub_host_online\{job="paseo-agent-hub"\} == 0/);
});

test("deploy env example and docs cover HUB_PUBLIC_URL, reverse-proxy Host preservation and the Vite proxy Host requirement", () => {
  const env = read("deploy/env.example");
  const readme = read("README.md");
  const vite = read("vite.config.ts");
  assert.match(env, /^#HUB_PUBLIC_URL=https:\/\/hub\.example\.com$/m);
  assert.match(env, /HUB_PUBLIC_URL/);
  assert.match(env, /preserve the browser Host header including non-default port/i);
  assert.match(readme, /\| `HUB_PUBLIC_URL` \|/);
  assert.match(readme, /Cross-origin requests/);
  assert.match(readme, /changeOrigin/);
  const viteCode = vite
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.match(viteCode, /proxy:\s*\{\s*"\/api":\s*\{\s*target:\s*"http:\/\/127\.0\.0\.1:7070",\s*ws:\s*true\s*\}\s*\}/);
  assert.doesNotMatch(viteCode, /changeOrigin\s*:/, "Vite proxy must preserve Host for same-origin API/WS checks");
});

test("deploy prometheus example includes the blackbox prerequisite and token handling guidance", () => {
  const prometheus = read("deploy/prometheus.example.yml");
  const monitoring = read("docs/robustness/MONITORING.md");
  assert.match(prometheus, /job_name:\s*paseo-agent-hub/);
  assert.match(prometheus, /job_name:\s*blackbox-hub-readyz/);
  assert.match(prometheus, /metrics_path:\s*\/probe/);
  assert.match(prometheus, /module:\s*\[http_2xx\]/);
  assert.match(prometheus, /credentials_file:\s*\/etc\/prometheus\/hub-token/);
  assert.match(prometheus, /0600/, "credentials file permissions are documented");
  assert.match(prometheus, /HUB_TOKEN/, "token privilege/risk guidance is documented");
  assert.match(monitoring, /deploy\/prometheus\.example\.yml/);
  assert.match(monitoring, /disabled/i);
});
