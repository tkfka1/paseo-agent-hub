import { useState } from "react";
import { api } from "../../api";
import { selection, useSelection } from "../../selection";
import { useLive } from "../../live";
import { type Boards } from "../../types";

export function BulkBar({ boards }: { boards: Boards }) {
  const sel = useSelection();
  const { agents } = useLive();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const targets = [...sel.keys].map((k) => {
    const i = k.indexOf(":");
    return { hostId: k.slice(0, i), id: k.slice(i + 1) };
  });
  const run = async (fn: (t: { hostId: string; id: string }) => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    const failed = (await Promise.allSettled(targets.map(fn))).filter((r) => r.status === "rejected").length;
    setBusy(false);
    setConfirm(false);
    if (failed) setError(`${failed}개 실패`);
    else selection.clear();
  };
  const n = targets.length;
  // Only simple tool requests; plans and questions need the full prompt.
  const pending = agents
    .filter((a) => sel.keys.has(`${a.hostId}:${a.id}`))
    .flatMap((a) => a.pendingPermissions.filter((p) => p.kind === "tool" && !p.actions?.length).map((p) => ({ a, p })));
  const seenable = agents
    .filter((a) => sel.keys.has(`${a.hostId}:${a.id}`) && a.requiresAttention && !a.pendingPermissions.length && a.attentionReason !== "permission")
    .map((a) => ({ hostId: a.hostId, agentId: a.id }));
  const answerAll = async (behavior: "allow" | "deny") => {
    setBusy(true);
    setError(null);
    const failed = (await Promise.allSettled(pending.map(({ a, p }) => api.permission(a.hostId, a.id, { requestId: p.id, behavior })))).filter(
      (r) => r.status === "rejected",
    ).length;
    setBusy(false);
    if (failed) setError(`${failed}개 실패`);
  };
  return (
    <div className="bulk-bar">
      <strong>{n}개</strong>
      <select
        value=""
        disabled={!n || busy}
        onChange={(e) => {
          const v = e.target.value;
          if (v) void run((t) => api.assign({ kind: "agent", ...t }, v === "-" ? null : v));
        }}
      >
        <option value="">그룹으로…</option>
        {boards.groups.map((g) => (
          <option key={g.id} value={g.id}>
            {g.name}
          </option>
        ))}
        <option value="-">미분류</option>
      </select>
      {confirm ? (
        <>
          <button type="button" className="button danger" disabled={busy} onClick={() => void run((t) => api.archive(t.hostId, t.id))}>
            {n}개 보관
          </button>
          <button type="button" className="button" onClick={() => setConfirm(false)}>
            취소
          </button>
        </>
      ) : (
        <button type="button" className="button" disabled={!n || busy} onClick={() => setConfirm(true)}>
          보관
        </button>
      )}
      {seenable.length ? (
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            api
              .seenMany(seenable)
              .then(selection.clear)
              .catch((e) => setError((e as Error).message))
              .finally(() => setBusy(false));
          }}
        >
          확인함 {seenable.length}
        </button>
      ) : null}
      {pending.length ? (
        <>
          <button type="button" className="button primary" disabled={busy} onClick={() => void answerAll("allow")}>
            권한 {pending.length}개 허용
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => void answerAll("deny")}>
            거절
          </button>
        </>
      ) : null}
      {error ? <span className="error small">{error}</span> : null}
      <span className="spacer" />
      <button type="button" className="button" onClick={selection.clear}>
        닫기
      </button>
    </div>
  );
}
