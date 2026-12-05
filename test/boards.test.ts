import { test } from "node:test";
import assert from "node:assert/strict";
import { BoardStore } from "../server/boards.ts";
import { memoryStorage } from "./helpers.ts";

test("groups, assignments and memos", async () => {
  const storage = memoryStorage();
  const boards = new BoardStore(storage);
  await boards.load();
  const g = await boards.addGroup("게임");
  await boards.assign({ kind: "agent", hostId: "h1", id: "a1" }, g.id);
  await boards.setNote("h1", "a1", "  확인 필요  ");
  await boards.setNote("h2", "a9", "다른 호스트");
  assert.equal(boards.get().assign["h1:a:a1"], g.id);
  assert.equal(boards.get().notes["h1:a1"], "확인 필요");

  await boards.setNote("h1", "a1", "   ");
  assert.equal(boards.get().notes["h1:a1"], undefined, "blank memo removes it");

  await boards.forgetHost("h2");
  assert.deepEqual(boards.get().notes, {});

  await boards.removeGroup(g.id);
  assert.deepEqual(boards.get().assign, {}, "removing a group drops its assignments");

  const reloaded = new BoardStore(storage);
  assert.deepEqual((await reloaded.load()).groups, []);
});
