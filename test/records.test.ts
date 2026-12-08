import { test } from "node:test";
import assert from "node:assert/strict";
import { RecordStore, ideaStatus, noteTitle, slugify } from "../server/records.ts";

const memory = () => {
  const m = new Map<string, unknown>();
  return { kind: "memory", get: async (k: string) => m.get(k) as any, set: async (k: string, v: unknown) => void m.set(k, v), close: async () => {}, m };
};

test("notes: title falls back to the first line, pin and edit, persisted", async () => {
  const st = memory();
  const s = new RecordStore(st as any);
  await s.load();
  const n = await s.addNote({ body: "# 장보기\n우유" });
  assert.equal(n.title, "장보기");
  await s.updateNote(n.id, { pinned: true, title: "마트" });
  const again = new RecordStore(st as any);
  await again.load();
  assert.equal(again.list("notes")[0].title, "마트");
  assert.equal(again.list("notes")[0].pinned, true);
  assert.equal(noteTitle("", ""), "새 메모");
});

test("ideas: statuses from mynote words, comments", async () => {
  const s = new RecordStore(memory() as any);
  await s.load();
  const i = await s.addIdea({ title: "앱", status: "doing" });
  assert.equal(i.status, "active");
  assert.equal(ideaStatus("완료"), "done");
  await s.addComment(i.id, "다음 단계");
  const c = s.list("ideas")[0].comments[0];
  await s.removeComment(i.id, c.id);
  assert.equal(s.list("ideas")[0].comments.length, 0);
});

test("wiki: unique Korean slugs, title change moves the slug", async () => {
  const s = new RecordStore(memory() as any);
  await s.load();
  const a = await s.addWiki({ title: "쿠버네티스 메모" });
  const b = await s.addWiki({ title: "쿠버네티스 메모" });
  assert.equal(a.slug, "쿠버네티스-메모");
  assert.equal(b.slug, "쿠버네티스-메모-2");
  await s.updateWiki(b.id, { title: "Argo CD" });
  assert.equal(s.list("wiki").find((d) => d.id === b.id)!.slug, "argo-cd");
  assert.equal(slugify("  "), "wiki");
});

test("import takes mynote shapes and skips what is already there", async () => {
  const s = new RecordStore(memory() as any);
  await s.load();
  const data = {
    notes: [{ id: "n1", title: "", body: "첫 줄\n둘째", pinned: true, created_at: "2026-01-02T00:00:00Z", updated_at: "2026-01-03T00:00:00Z" }],
    ideas: [{ id: "i1", title: "아이디어", body: "", category: "개발", status: "정리중", comments: [{ id: "c1", body: "메모", created_at: "2026-01-02T00:00:00Z" }] }],
    wiki: [{ id: "w1", slug: "intro", title: "소개", tag: "일상", content: "# 안녕" }],
  };
  assert.deepEqual(await s.import(data), { notes: 1, ideas: 1, wiki: 1 });
  assert.deepEqual(await s.import(data), { notes: 0, ideas: 0, wiki: 0 });
  assert.equal(s.list("notes")[0].title, "첫 줄");
  assert.equal(s.list("ideas")[0].status, "open");
  assert.equal(s.list("wiki")[0].slug, "intro");
});

test("wiki history: one version per editing session, restore keeps the replaced text, delete drops it", async (t) => {
  const st = memory();
  const s = new RecordStore(st as any);
  await s.load();
  const d = await s.addWiki({ title: "배포", content: "v1" });
  // Saves within one session (autosave) keep no versions.
  await s.updateWiki(d.id, { content: "v1 수정" });
  assert.equal(s.wikiHistory(d.id).length, 0);
  // After a pause, the next change keeps what was there before it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  await s.updateWiki(d.id, { content: "v2" });
  await s.updateWiki(d.id, { content: "v2 더" });
  assert.deepEqual(s.wikiHistory(d.id).map((v) => v.content), ["v1 수정"]);
  // An unchanged save is not a new session.
  t.mock.timers.setTime(Date.now() + 11 * 60_000);
  await s.updateWiki(d.id, { content: "v2 더" });
  assert.equal(s.wikiHistory(d.id).length, 1);
  // Restore brings the old text back and keeps the current one as a version; it survives a reload.
  const back = await s.restoreWiki(d.id, s.wikiHistory(d.id)[0].at);
  assert.equal(back.content, "v1 수정");
  const again = new RecordStore(st as any);
  await again.load();
  assert.deepEqual(again.wikiHistory(d.id).map((v) => v.content), ["v2 더", "v1 수정"]);
  await assert.rejects(async () => s.restoreWiki(d.id, "nope"), /찾을 수 없습니다/);
  await s.remove("wiki", d.id);
  assert.equal((st.m.get("records-wiki-history") as any)[d.id], undefined);
});

test("wiki links, backlinks and saved-reply titles", async () => {
  const { wikiLinks, backlinks } = await import("../web/pages/records/Wiki.tsx");
  const { recordTitle } = await import("../web/components/SaveToRecord.tsx");
  const docs = [
    { id: "1", slug: "쿠버네티스", title: "쿠버네티스", tag: "", content: "", createdAt: "", updatedAt: "" },
    { id: "2", slug: "배포", title: "배포", tag: "", content: "[[쿠버네티스|k8s]] 참고, [[없는 문서]]", createdAt: "", updatedAt: "" },
  ];
  assert.equal(wikiLinks(docs[1].content, docs), "[k8s](#/wiki/%EC%BF%A0%EB%B2%84%EB%84%A4%ED%8B%B0%EC%8A%A4) 참고, [없는 문서](#/wiki/%EC%97%86%EB%8A%94-%EB%AC%B8%EC%84%9C?new=%EC%97%86%EB%8A%94%20%EB%AC%B8%EC%84%9C)");
  assert.deepEqual(backlinks(docs[0], docs).map((d) => d.id), ["2"]);
  assert.deepEqual(backlinks(docs[1], docs), []);
  assert.equal(recordTitle("\n## **배포 순서**\n1. 빌드"), "배포 순서");
  assert.equal(recordTitle("   "), "에이전트 답변");
});
