import { test } from "node:test";
import assert from "node:assert/strict";
import { checksumOf, exportBackup, importBackup, validateBackup } from "../server/backup.ts";
import type { Storage } from "../server/storage.ts";
import { faultyStorage } from "./faultStorage.ts";
import { memoryStorage } from "./helpers.ts";

const host = (id: string) => ({ id, connection: `ws://${id}:1` });
const envelope = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  format: "paseo-agent-hub-backup",
  version: 1,
  createdAt: "2026-01-01T00:00:00.000Z",
  data,
  ...extra,
});
const backupError = (code: string) => (error: Error & { code?: string; statusCode?: number }) => {
  assert.equal(error.code, code);
  assert.equal(error.statusCode, 400);
  return true;
};

function committedFailingStorage(
  inner: Storage,
  shouldFail: (key: string, value: unknown, attempt: number) => boolean,
): Storage {
  const attempts = new Map<string, number>();
  return {
    kind: `${inner.kind}+committed`,
    async get<T>(key: string): Promise<T | undefined> {
      return inner.get<T>(key);
    },
    async set(key: string, value: unknown): Promise<void> {
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      await inner.set(key, value);
      if (shouldFail(key, value, attempt)) {
        throw Object.assign(new Error(`injected committed failure for ${key}`), { committed: true });
      }
    },
    async delete(key: string): Promise<void> {
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      await inner.delete(key);
    },
    close: () => inner.close(),
  };
}

test("new backups carry a checksum; corruption or unsophisticated edits are rejected before any write", async () => {
  const source = memoryStorage();
  await source.set("hosts", [host("h1")]);
  await source.set("settings", { notify: { permission: true } });
  const backup = await exportBackup(source);
  assert.equal(backup.checksum, checksumOf(backup.data));
  assert.equal(
    backup.checksum,
    checksumOf({ settings: { notify: { permission: true } }, hosts: [host("h1")] }),
    "checksum ignores nested object key order",
  );

  const tampered = JSON.parse(JSON.stringify(backup));
  tampered.data.hosts.push(host("evil"));
  const target = memoryStorage();
  await assert.rejects(importBackup(target, tampered), backupError("backup_corrupt"));
  assert.equal(target.data.size, 0, "nothing is written for a corrupt backup");

  const badChecksum = { ...backup, checksum: "0".repeat(64) };
  await assert.rejects(importBackup(target, badChecksum), /손상/);
  assert.equal(target.data.size, 0);

  // Checksum is checked before unknown-key/null/schema errors, so corruption is consistently backup_corrupt.
  const corruptWithUnknownKey = JSON.parse(JSON.stringify(backup));
  corruptWithUnknownKey.data.unknownKey = [];
  await assert.rejects(importBackup(target, corruptWithUnknownKey), backupError("backup_corrupt"));
  const corruptWithNull = JSON.parse(JSON.stringify(backup));
  corruptWithNull.data.hosts = null;
  await assert.rejects(importBackup(target, corruptWithNull), backupError("backup_corrupt"));
  assert.equal(target.data.size, 0);
});

test("checksum rejects invalid types, wrong lengths, uppercase and illegal hex", async () => {
  const source = memoryStorage();
  await source.set("hosts", [host("h1")]);
  const backup = await exportBackup(source);
  const target = memoryStorage();
  for (const checksum of [null, 1, [], {}, "", "A".repeat(64), "0".repeat(63), "g".repeat(64), `${"0".repeat(64)}0`]) {
    await assert.rejects(importBackup(target, { ...backup, checksum }), backupError("backup_corrupt"), `rejects checksum ${JSON.stringify(checksum)}`);
  }
  assert.equal(target.data.size, 0);
});

test("nested key order is checksum-independent while array order and nested value edits are covered", () => {
  const a = checksumOf({
    boards: { groups: [{ id: "g1" }], assign: { b: "2", a: "1" } },
    hosts: [host("h1"), host("h2")],
  });
  const reordered = checksumOf({
    hosts: [host("h1"), host("h2")],
    boards: { assign: { a: "1", b: "2" }, groups: [{ id: "g1" }] },
  });
  assert.equal(a, reordered);
  const arrayReordered = checksumOf({
    boards: { groups: [{ id: "g1" }], assign: { a: "1", b: "2" } },
    hosts: [host("h2"), host("h1")],
  });
  assert.notEqual(a, arrayReordered, "array order changes the checksum");
  const nestedEdit = checksumOf({
    boards: { groups: [{ id: "g1" }], assign: { a: "changed", b: "2" } },
    hosts: [host("h1"), host("h2")],
  });
  assert.notEqual(a, nestedEdit, "nested values are covered");
});

test("nested array and value tampering is rejected before writes", async () => {
  const source = memoryStorage();
  await source.set("hosts", [host("h1"), host("h2")]);
  await source.set("boards", { groups: [{ id: "g1" }], assign: { a: "1" } });
  const backup = JSON.parse(JSON.stringify(await exportBackup(source)));

  const reordered = JSON.parse(JSON.stringify(backup));
  reordered.data.hosts.reverse();
  const target = memoryStorage();
  await assert.rejects(importBackup(target, reordered), backupError("backup_corrupt"));

  const nested = JSON.parse(JSON.stringify(backup));
  nested.data.boards.assign.a = "2";
  await assert.rejects(importBackup(target, nested), backupError("backup_corrupt"));
  assert.equal(target.data.size, 0);
});

test("older backups without a checksum still restore; the unkeyed checksum can be stripped or recomputed", async () => {
  const target = memoryStorage();
  const old = envelope({ hosts: [host("h1")] });
  assert.deepEqual(await importBackup(target, old), ["hosts"]);
  assert.deepEqual(await target.get("hosts"), [host("h1")]);

  // Documented limitation: the optional unkeyed SHA-256 is not an authenticity control.
  const source = memoryStorage();
  await source.set("hosts", [host("h1")]);
  const backup = await exportBackup(source);
  const stripped = JSON.parse(JSON.stringify(backup));
  delete stripped.checksum;
  const strippedTarget = memoryStorage();
  assert.deepEqual(await importBackup(strippedTarget, stripped), ["hosts"], "stripping the checksum looks like a legacy backup");

  const recomputed = JSON.parse(JSON.stringify(backup));
  recomputed.data.hosts[0].label = "edited";
  recomputed.checksum = checksumOf(recomputed.data);
  const recomputedTarget = memoryStorage();
  assert.deepEqual(await importBackup(recomputedTarget, recomputed), ["hosts"], "an attacker can recompute SHA-256");
  assert.equal((await recomputedTarget.get<Array<{ label?: string }>>("hosts"))?.[0].label, "edited");
});

test("nested own __proto__ keys are covered by the checksum without prototype pollution", async () => {
  const raw = JSON.parse(
    '{"format":"paseo-agent-hub-backup","version":1,"createdAt":"2026-01-01T00:00:00.000Z","data":{"boards":{"groups":[],"__proto__":{"polluted":true}}}}',
  );
  assert.ok(Object.prototype.hasOwnProperty.call(raw.data.boards, "__proto__"), "fixture has an own __proto__ data property");
  const checksum = checksumOf(raw.data);
  const plainChecksum = checksumOf(JSON.parse('{"boards":{"groups":[]}}'));
  assert.notEqual(checksum, plainChecksum, "own __proto__ is serialized into the canonical payload");

  const withoutProto = JSON.parse(JSON.stringify(raw));
  delete withoutProto.data.boards["__proto__"];
  withoutProto.checksum = checksum;
  const target = memoryStorage();
  await assert.rejects(importBackup(target, withoutProto), backupError("backup_corrupt"), "removing the nested key changes the checksum");
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  const accepted = memoryStorage();
  assert.deepEqual(await importBackup(accepted, { ...raw, checksum }), ["boards"]);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("checksumOf rejects ambiguous, cyclic, deep and non-plain data explicitly instead of throwing TypeErrors", () => {
  const expectInvalid = (value: unknown, pattern?: RegExp) => {
    assert.throws(
      () => checksumOf(value as never),
      (error: Error & { code?: string; statusCode?: number }) => {
        assert.equal(error.statusCode, 400);
        assert.equal(error.code, "backup_invalid_data");
        assert.ok(!(error instanceof TypeError), "not an accidental TypeError");
        if (pattern) assert.match(error.message, pattern);
        return true;
      },
    );
  };

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expectInvalid({ boards: cyclic }, /순환/);

  let deep: Record<string, unknown> = {};
  for (let i = 0; i < 105; i++) deep = { next: deep };
  expectInvalid({ boards: deep }, /중첩/);

  expectInvalid({ boards: { groups: [], big: 1n } });
  expectInvalid({ boards: { groups: [], date: new Date() } });
  expectInvalid({ boards: { groups: [], map: new Map() } });
  class Custom {}
  expectInvalid({ boards: { groups: [], custom: new Custom() } });
  expectInvalid({ boards: { groups: [], fn: () => undefined } });
  expectInvalid({ boards: { groups: [], sym: Symbol("x") } });
  expectInvalid({ boards: { groups: [], undef: undefined } });
  const sparse: unknown[] = [];
  sparse.length = 2;
  sparse[1] = 1;
  expectInvalid({ boards: { groups: [], sparse } });
  expectInvalid({ boards: { groups: [], nan: Number.NaN } });
  expectInvalid({ boards: { groups: [], inf: Number.POSITIVE_INFINITY } });

  let getterCalled = false;
  const accessor: Record<string, unknown> = { groups: [] };
  Object.defineProperty(accessor, "secret", {
    enumerable: true,
    get() {
      getterCalled = true;
      return "value";
    },
  });
  expectInvalid({ boards: accessor }, /접근자/);
  assert.equal(getterCalled, false, "canonicalization rejects accessors without invoking getters");

  const proxy = new Proxy({ groups: [] }, { ownKeys: () => { throw new Error("proxy trap"); } }) as unknown as Record<string, unknown>;
  expectInvalid({ boards: proxy });

  const shared = { groups: [] };
  const first = checksumOf({ boards: shared, hosts: [] });
  const second = checksumOf({ boards: shared, hosts: [] });
  assert.equal(first, second, "repeated/shared non-cyclic values are deterministic");
  assert.equal(checksumOf({ hosts: [], boards: { n: -0 } } as never), checksumOf({ hosts: [], boards: { n: 0 } } as never));
});

test("invalid canonical data on the import path returns explicit 400 errors", async () => {
  const target = memoryStorage();
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const boards of [cyclic, { groups: [], big: 1n }]) {
    await assert.rejects(importBackup(target, envelope({ boards })), (error: Error & { code?: string; statusCode?: number }) => {
      assert.equal(error.statusCode, 400);
      assert.equal(error.code, "backup_invalid_data");
      return true;
    });
  }
  assert.equal(target.data.size, 0);
});

test("isPlainObject rejects class instances and custom prototypes while accepting null prototypes", async () => {
  const target = memoryStorage();
  class FakeEnvelope {
    format = "paseo-agent-hub-backup";
    version = 1;
    createdAt = "2026-01-01T00:00:00.000Z";
    data = { hosts: [host("h1")] };
  }
  await assert.rejects(importBackup(target, new FakeEnvelope()), (error: Error & { statusCode?: number }) => {
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /백업 파일이 아닙니다/);
    return true;
  });
  class CustomBoards {
    groups: unknown[] = [];
  }
  await assert.rejects(importBackup(target, envelope({ boards: new CustomBoards() })), (error: Error & { statusCode?: number }) => {
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /일반 JSON 객체|boards/);
    return true;
  });
  const inherited = Object.assign(Object.create({ inherited: true }), { groups: [] });
  await assert.rejects(importBackup(target, envelope({ boards: inherited })), (error: Error & { statusCode?: number }) => {
    assert.equal(error.statusCode, 400);
    assert.match(error.message, /일반 JSON 객체|boards/);
    return true;
  });

  const nullProtoData = Object.create(null) as Record<string, unknown>;
  const nullProtoBoards = Object.create(null) as Record<string, unknown>;
  nullProtoBoards.groups = [];
  nullProtoData.boards = nullProtoBoards;
  const backup = validateBackup(envelope(nullProtoData, { checksum: checksumOf(nullProtoData as never) }));
  assert.deepEqual(Object.keys(backup.data), ["boards"]);
});

test("a restore that fails midway puts back keys that were already overwritten", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("old-host")]);
  await inner.set("boards", { groups: [{ id: "old-group" }], assign: {} });
  const target = faultyStorage(inner, { set: (key) => key === "boards" });
  const backup = envelope({
    hosts: [host("new-host")],
    boards: { groups: [{ id: "new-group" }], assign: {} },
  });
  await assert.rejects(importBackup(target, backup), /injected set failure/);
  assert.deepEqual(await inner.get("hosts"), [host("old-host")], "the overwritten key is rolled back to its previous value");
  assert.deepEqual(await inner.get("boards"), { groups: [{ id: "old-group" }], assign: {} }, "the failed key keeps its old value");
});

test("a committed write error is rolled back for existing and new keys", async () => {
  const existingInner = memoryStorage();
  await existingInner.set("hosts", [host("old-host")]);
  const existing = committedFailingStorage(existingInner, (key, _value, attempt) => key === "hosts" && attempt === 1);
  await assert.rejects(importBackup(existing, envelope({ hosts: [host("new-host")] })), /injected committed failure for hosts/);
  assert.deepEqual(await existingInner.get("hosts"), [host("old-host")], "the committed existing key is restored to its old value");

  const newInner = memoryStorage();
  const created = committedFailingStorage(newInner, (key, _value, attempt) => key === "boards" && attempt === 1);
  await assert.rejects(importBackup(created, envelope({ boards: { groups: [] } })), /injected committed failure for boards/);
  assert.equal(await newInner.get("boards"), undefined, "the committed new key is deleted during rollback");

  const laterInner = memoryStorage();
  await laterInner.set("hosts", [host("old-host")]);
  const later = committedFailingStorage(laterInner, (key, _value, attempt) => key === "boards" && attempt === 1);
  await assert.rejects(
    importBackup(later, envelope({ hosts: [host("new-host")], boards: { groups: [{ id: "new" }] } })),
    /injected committed failure for boards/,
  );
  assert.deepEqual(await laterInner.get("hosts"), [host("old-host")], "earlier keys roll back");
  assert.equal(await laterInner.get("boards"), undefined, "the later committed new key is deleted");
});

test("a committed error during rollback itself is treated as a successful rollback for that key", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("old-host")]);
  const target = committedFailingStorage(inner, (key, _value, attempt) => key === "hosts" && attempt <= 2);
  await assert.rejects(importBackup(target, envelope({ hosts: [host("new-host")] })), (error: Error & { code?: string; committed?: boolean }) => {
    assert.match(error.message, /injected committed failure for hosts/);
    assert.equal(error.code, undefined, "rollback is not reported as failed");
    assert.equal(error.committed, true, "the original committed-write error is preserved");
    return true;
  });
  assert.deepEqual(await inner.get("hosts"), [host("old-host")]);
});

test("rollback failures are structured and preserve the original status/code", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("old-host")]);
  await inner.set("settings", { notify: { permission: true } });
  const primary = Object.assign(new Error("injected storage outage"), { statusCode: 503, code: "storage_unavailable" });
  const target = faultyStorage(inner, {
    set: (key) => (key === "settings" ? primary : false),
    delete: (key) => (key === "boards" ? new Error("injected rollback failure") : false),
  });
  let caught: (Error & {
    statusCode?: number;
    code?: string;
    originalCode?: string;
    originalStatusCode?: number;
    rollbackFailed?: boolean;
    failedKeys?: string[];
    rollbackFailures?: Array<{ key: string; error: string }>;
    cause?: unknown;
    detail?: unknown;
  }) | null = null;
  await assert.rejects(
    importBackup(
      target,
      envelope({ hosts: [host("new-host")], boards: { groups: [] }, settings: { notify: { permission: false } } }),
    ),
    (error: Error) => {
      caught = error as typeof caught;
      return true;
    },
  );
  const error = caught!;
  assert.equal(error.statusCode, 503, "original statusCode preserved");
  assert.equal(error.code, "restore_rollback_failed");
  assert.equal(error.originalCode, "storage_unavailable");
  assert.equal(error.originalStatusCode, 503);
  assert.equal(error.rollbackFailed, true);
  assert.deepEqual(error.failedKeys, ["boards"]);
  assert.equal(error.rollbackFailures?.length, 1);
  assert.equal(error.rollbackFailures?.[0].key, "boards");
  assert.match(error.rollbackFailures?.[0].error ?? "", /injected rollback failure/);
  assert.equal(error.cause, primary);
  assert.match(error.message, /injected storage outage/);
  assert.match(error.message, /boards/);
  assert.deepEqual((error.detail as { failedKeys?: string[] })?.failedKeys, ["boards"]);
  assert.deepEqual(await inner.get("hosts"), [host("old-host")], "rollback still restores the keys it can");
});

test("restore snapshots every key before writing anything and reports later snapshot failures", async () => {
  const inner = memoryStorage();
  await inner.set("hosts", [host("old")]);
  let setCalls = 0;
  const failingGet = faultyStorage(inner, { get: (key) => key === "boards" });
  const target: Storage = {
    kind: failingGet.kind,
    get: (key) => failingGet.get(key),
    set: async (key, value) => {
      setCalls += 1;
      return failingGet.set(key, value);
    },
    delete: (key) => failingGet.delete(key),
    close: () => failingGet.close(),
  };
  await assert.rejects(
    importBackup(target, envelope({ hosts: [host("new")], boards: { groups: [] } })),
    /injected get failure for boards/,
  );
  assert.equal(setCalls, 0, "no write starts until all snapshot reads succeed");
  assert.deepEqual(await inner.get("hosts"), [host("old")], "a later snapshot failure leaves data untouched");
  assert.equal(await inner.get("boards"), undefined);
});
