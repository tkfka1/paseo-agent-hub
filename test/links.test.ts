import { test } from "node:test";
import assert from "node:assert/strict";
import { trimUrl } from "../web/components/Markdown.tsx";

test("bare URLs drop trailing punctuation and unmatched parentheses, keep balanced ones", () => {
  assert.equal(trimUrl("https://example.com/a."), "https://example.com/a");
  assert.equal(trimUrl("https://example.com/a),"), "https://example.com/a");
  assert.equal(trimUrl("https://en.wikipedia.org/wiki/Foo_(bar)"), "https://en.wikipedia.org/wiki/Foo_(bar)");
  assert.equal(trimUrl("https://example.com/?q=1&x=2"), "https://example.com/?q=1&x=2");
});

test("timelines: long reasoning and tool output are clipped in the list, the full tool call is kept", async () => {
  const { slimEntries, fullToolCall, clipText, CLIP_AT } = await import("../server/timeline.ts");
  const big = "a".repeat(5000) + "MIDDLE" + "z".repeat(50_000);
  const entries = [
    { seqStart: 1, item: { type: "reasoning", text: big } },
    { seqStart: 2, item: { type: "tool_call", callId: "c1", name: "shell", status: "completed", detail: { type: "shell", command: "ls", output: big } } },
    { seqStart: 3, item: { type: "assistant_message", text: big } },
    { seqStart: 4, item: { type: "tool_call", callId: "c2", detail: { type: "shell", command: "pwd", output: "/tmp" } } },
  ];
  const slim = slimEntries("h", "a", entries) as any[];
  assert.ok(slim[0].item.text.length < CLIP_AT + 100 && slim[0].item.clipped.text === big.length);
  assert.ok(slim[1].item.detail.output.length < CLIP_AT + 100 && slim[1].item.detail.command === "ls");
  assert.equal(slim[1].item.clipped.output, big.length);
  assert.equal(slim[2].item.text, big, "replies are never clipped");
  assert.equal(slim[3].item, entries[3].item, "short tool calls stay as they are");
  assert.equal(fullToolCall("h", "a", "c1")?.detail.output, big);
  assert.ok(clipText(big).startsWith("aaa") && clipText(big).endsWith("zzz") && clipText(big).includes("자 생략"));
});

test("read aloud: code, links and Markdown marks are not read", async () => {
  const { speakable } = await import("../web/speech.ts");
  const text = "## 결과\n**배포**가 끝났습니다. 자세한 건 [대시보드](https://x.example/d)를 보세요.\n```sh\nkubectl get pods\n```\n- `npm test` 통과\nhttps://raw.example/a";
  const out = speakable(text);
  assert.ok(out.startsWith("결과\n배포가 끝났습니다. 자세한 건 대시보드를 보세요."));
  assert.ok(out.includes("(코드는 생략)") && out.includes("npm test 통과") && out.includes("(링크)"));
  assert.ok(!/[#*`]|kubectl|https?:/.test(out));
});

test("quota replies are recognised, with the reset time when given", async () => {
  const { quotaOf } = await import("../server/views.ts");
  const at = "2026-12-08T09:27:18.000Z";
  const q = quotaOf("⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 149h25m50s.", at);
  assert.equal(q?.message.startsWith("Individual quota reached"), true);
  assert.equal(q?.resetsAt, new Date(Date.parse(at) + (149 * 60 + 25) * 60_000).toISOString());
  assert.ok(quotaOf("You've hit your usage limit. Try again later.", at));
  assert.equal(quotaOf("You've hit your usage limit.", at)?.resetsAt, null);
  assert.ok(quotaOf("Rate limit exceeded, resets in 2d 3h", at)?.resetsAt);
  assert.equal(quotaOf("테스트 결과 한도 초과 오류는 없었고 배포를 마쳤습니다.".repeat(30), at), null, "long replies are real answers");
  assert.equal(quotaOf("배포를 마쳤습니다.", at), null);
  assert.equal(quotaOf('The controller alert should also say "한도 소진" when the turn fails with a limit error.', at), null, "talking about limits");
  assert.equal(quotaOf("| 02 | 토큰 비용 한도 설정 | 사용자별 한도 · 초과 시 중지 |", at), null);
  assert.ok(quotaOf("[System Error] You've hit your 5-hour limit · resets 5:40am (Asia/Seoul)", at));
  assert.ok(quotaOf("사용 한도를 모두 초과했습니다. 내일 다시 시도하세요.", at));
});

test("Claude's 5-hour limit with a clock time, and an expired login", async () => {
  const { quotaOf, needsLogin } = await import("../server/views.ts");
  const at = "2026-12-08T10:00:00.000Z"; // 19:00 in Seoul
  const q = quotaOf("You've hit your 5-hour limit · resets 8:50pm (Asia/Seoul)", at);
  assert.equal(q?.resetsAt, "2026-12-08T11:50:00.000Z");
  assert.equal(quotaOf("You've hit your 5-hour limit · resets 5:40am (Asia/Seoul)", at)?.resetsAt, "2026-12-08T20:40:00.000Z", "the next morning");
  assert.equal(needsLogin("Failed to authenticate: this login reached its time limit and needs to sign in again"), true);
  assert.equal(needsLogin("ACP agent exited unexpectedly (0)"), false);
});

test("answers to an agent's question carry every key a provider looks up", async () => {
  const { answerKeys } = await import("../web/components/Permission.tsx");
  // Codex async question: options [], isOther, looked up by "0" / "Question 1".
  const codex = answerKeys([{ id: "0", header: "Question 1", question: "테스트 계정은 어디에 있나요?" }], () => "비밀 저장소의 테스트 항목");
  assert.equal(codex["0"], "비밀 저장소의 테스트 항목");
  assert.equal(codex["Question 1"], "비밀 저장소의 테스트 항목");
  // Claude: by question text (or header); Codex app-server: by header.
  const claude = answerKeys([{ question: "어느 쪽?", header: "방향" }, { question: "몇 개?", header: "개수" }], (i) => ["왼쪽", "3"][i]);
  assert.equal(claude["어느 쪽?"], "왼쪽");
  assert.equal(claude["방향"], "왼쪽");
  assert.equal(claude["몇 개?"], "3");
  assert.equal(claude["1"], "3");
});

test("a question's one-line summary is what it asks, not the word Question", async () => {
  const { requestSummary } = await import("../web/components/Permission.tsx");
  const q = (n: number) => ({ id: "1", kind: "question", name: "AskUserQuestion", title: "Question", input: { questions: Array.from({ length: n }, (_, i) => ({ question: `질문 ${i + 1}?`, options: [] })) } });
  assert.equal(requestSummary(q(1) as never), "질문: 질문 1?");
  assert.equal(requestSummary(q(3) as never), "질문: 질문 1? 외 2개");
  assert.equal(requestSummary({ id: "2", kind: "tool", name: "Bash", title: "Bash", input: { command: "ls -la" } } as never), "Bash: ls -la");
});

test("images in replies load only from the agent's working folder", async () => {
  const { imageUrl } = await import("../web/components/AgentImage.tsx");
  const ctx = { hostId: "h1", agentId: "a1", cwd: "/work/proj" };
  const raw = (p: string) => `./api/hosts/h1/agents/a1/file/raw?path=${encodeURIComponent(p)}`;
  assert.equal(imageUrl("out/chart.png", ctx), raw("out/chart.png"));
  assert.equal(imageUrl("./out/chart.png", ctx), raw("out/chart.png"));
  assert.equal(imageUrl("/work/proj/out/a b.png", ctx), raw("out/a b.png"));
  assert.equal(imageUrl("file:///work/proj/x.png", ctx), raw("x.png"));
  assert.equal(imageUrl("<out/chart.png>", ctx), raw("out/chart.png"));
  const outside = (p: string) => `./api/hosts/h1/agents/a1/image?path=${encodeURIComponent(p)}`;
  assert.equal(imageUrl("/work/project-other/x.png", ctx), outside("/work/project-other/x.png"), "a folder that only starts the same is outside");
  assert.equal(imageUrl("/mnt/data/shot.png", ctx), outside("/mnt/data/shot.png"), "outside: read only if the reply names it (server checks)");
  assert.equal(imageUrl("sandbox:/mnt/data/shot.png", ctx), outside("/mnt/data/shot.png"), "ChatGPT-style sandbox: link");
  assert.equal(imageUrl("/etc/passwd", ctx), null, "not an image");
  assert.equal(imageUrl("/mnt/../etc/x.png", ctx), null);
  assert.equal(imageUrl("../x.png", ctx), null);
  assert.equal(imageUrl("out/../../x.png", ctx), null);
  assert.equal(imageUrl("https://example.com/x.png", ctx), null, "no other sites");
  assert.equal(imageUrl("javascript:alert(1)", ctx), null);
  assert.ok(imageUrl("data:image/png;base64,iVBORw0KGgo=", null)?.startsWith("data:image/png"));
  assert.equal(imageUrl("data:text/html;base64,PGI+", ctx), null);
  assert.equal(imageUrl("out/chart.png", null), null, "outside a chat");
  assert.equal(imageUrl("C:\\work\\proj\\out\\c.png", { ...ctx, cwd: "C:\\work\\proj" }), raw("out/c.png"), "Windows host");
});

test("the server reads a picture outside the folder only for an absolute image path without ..", async () => {
  const { replyImagePath } = await import("../server/hostOps.ts");
  assert.ok(replyImagePath("/mnt/data/shot.png"));
  assert.ok(replyImagePath("C:\\Users\\me\\shot.jpg"));
  assert.ok(!replyImagePath("shot.png"), "relative");
  assert.ok(!replyImagePath("/mnt/../etc/shot.png"));
  assert.ok(!replyImagePath("/etc/passwd"));
  assert.ok(!replyImagePath("/home/me/.ssh/id_rsa"));
});

test("card previews: pictures and tables read as words, not markdown symbols", async () => {
  const { plain } = await import("../server/views.ts");
  const t = plain("## 결과\n\n모바일 첫 화면입니다.\n\n![모바일](phone.png)\n\n![](x.png)\n\n| 항목 | 값 |\n|---|---|\n| 로딩 | 1.2초 |");
  assert.equal(t, "결과 모바일 첫 화면입니다. [이미지: 모바일] [이미지] 항목 · 값 로딩 · 1.2초");
});

test("a file that is gone is a 404, other errors stay errors", async () => {
  const { notFound } = await import("../server/hostOps.ts");
  assert.equal((notFound(new Error("ENOENT: no such file or directory, realpath '/tmp/q'")) as { statusCode?: number }).statusCode, 404);
  const other = new Error("timeout");
  assert.equal(notFound(other), other);
});

test("videos and pictures a reply links to: the media route, never other sites or ..", async () => {
  const { mediaUrl } = await import("../web/components/AgentImage.tsx");
  const { mediaMime } = await import("../server/hostOps.ts");
  const ctx = { hostId: "h1", agentId: "a1", cwd: "/work/proj" };
  const media = (p: string) => `./api/hosts/h1/agents/a1/media?path=${encodeURIComponent(p)}`;
  assert.equal(mediaUrl("sandbox:/mnt/data/scroll.webm", ctx), media("/mnt/data/scroll.webm"));
  assert.equal(mediaUrl("out/demo.mp4", ctx), media("out/demo.mp4"));
  assert.equal(mediaUrl("file:///work/proj/a.mov", ctx), media("/work/proj/a.mov"));
  assert.equal(mediaUrl("https://example.com/a.mp4", ctx), null);
  assert.equal(mediaUrl("/mnt/../etc/a.webm", ctx), null);
  assert.equal(mediaUrl("/mnt/data/notes.txt", ctx), null, "only pictures and videos");
  assert.equal(mediaUrl("a.webm", null), null);
  assert.equal(mediaMime("/x/a.webm"), "video/webm");
  assert.equal(mediaMime("/x/a.MP4"), "video/mp4");
  assert.equal(mediaMime("/x/a.svg"), null, "no svg (it can carry scripts)");
  assert.equal(mediaMime("/x/a.html"), null);
});
