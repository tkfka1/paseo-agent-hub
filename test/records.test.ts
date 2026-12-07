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
