import { useEffect, useState } from "react";
import { api, type FavoritesConfig } from "../api";
import { Markdown } from "../components/Markdown";
import { useRecords } from "../records";
import { SnippetPicker } from "../automation";
import type { Agent, PermissionRequest } from "../types";

const keyOf = (a: Agent) => `${a.hostId}:${a.id}`;
const newId = () => Math.random().toString(36).slice(2, 10);

/** The agent's reply since its last message, from the end of its timeline. */
function lastReply(entries: Array<{ item: any }>): string {
  const parts: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const it = entries[i].item;
    if (it?.type === "user_message") break;
    if (it?.type === "assistant_message") parts.unshift(String(it.text ?? ""));
  }
  return parts.join("");
}

/** Under a favorite row: its last reply, its permission requests (allow / deny here), and a line to send it something. */
export function FavDetail({ agent, route }: { agent: Agent; route?: React.ReactNode }) {
  const [reply, setReply] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Reload when the agent moves on (finishes, gets a new message).
  const stamp = `${agent.status}|${agent.updatedAt}`;
  useEffect(() => {
    let live = true;
    api
      .timeline(agent.hostId, agent.id)
      .then((p) => live && setReply(lastReply(p.entries as any)))
      .catch((e) => live && setReply(`(불러오지 못함: ${(e as Error).message})`));
    return () => {
      live = false;
    };
  }, [agent.hostId, agent.id, stamp]);
  const act = (fn: () => Promise<unknown>, done: string) => {
    setBusy(true);
    setMsg(null);
    fn()
      .then(() => setMsg(done))
      .catch((e) => setMsg((e as Error).message))
      .finally(() => setBusy(false));
  };
  const send = () => {
    const t = text.trim();
    if (!t) return;
    act(() => api.send(agent.hostId, agent.id, t, undefined, undefined, "queue").then(() => setText("")), agent.status === "running" ? "끝나면 보냅니다" : "보냈습니다");
  };
  return (
    <div className="fav-detail">
      {agent.pendingPermissions.map((p: PermissionRequest) => (
        <div key={p.id} className="fav-perm">
          <span className="hk-badge hk-badge--warning">권한 요청</span>
          <span className="fav-perm-text">{p.title || p.name || p.kind}</span>
          <button type="button" className="button small primary" disabled={busy} onClick={() => act(() => api.permission(agent.hostId, agent.id, { requestId: p.id, behavior: "allow" }), "허용했습니다")}>
            허용
          </button>
          <button type="button" className="button small" disabled={busy} onClick={() => act(() => api.permission(agent.hostId, agent.id, { requestId: p.id, behavior: "deny" }), "거절했습니다")}>
            거절
          </button>
        </div>
      ))}
      {agent.status === "error" || agent.attentionReason === "error" ? (
        <div className="fav-perm">
          <span className="hk-badge hk-badge--danger">오류</span>
          <span className="fav-perm-text">{agent.lastError ?? "작업이 오류로 멈췄습니다"}</span>
          <button type="button" className="button small primary" disabled={busy} onClick={() => act(() => api.retry(agent.hostId, agent.id), "마지막 메시지를 다시 보냈습니다")}>
            다시 보내기
          </button>
          <button type="button" className="button small" disabled={busy} title="제공자 세션을 다시 엽니다" onClick={() => act(() => api.reload(agent.hostId, agent.id), "다시 로드했습니다")}>
            다시 로드
          </button>
        </div>
      ) : null}
      {route ? <div className="fav-detail-route">{route}</div> : null}
      <div className="fav-reply">{reply == null ? <span className="muted small">불러오는 중…</span> : reply.trim() ? <Markdown text={reply.length > 4000 ? `${reply.slice(0, 4000)}…` : reply} /> : <span className="muted small">(아직 답이 없습니다)</span>}</div>
      <div className="fav-send">
        <input
          value={text}
          placeholder={agent.status === "running" ? "끝나면 보낼 메시지" : "메시지 보내기"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) (e.preventDefault(), send());
          }}
          aria-label={`${agent.title ?? "에이전트"}에게 보내기`}
        />
        <button type="button" className="button small primary" disabled={busy || !text.trim()} onClick={send}>
          보내기
        </button>
        {msg ? <span className="muted small">{msg}</span> : null}
      </div>
    </div>
  );
}

/** Shown while rows are ticked: one message to all of them. */
export function BulkSend({ targets, onDone }: { targets: Agent[]; onDone: () => void }) {
  const [text, setText] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setBusy(true);
    const results = await Promise.allSettled(targets.map((a) => api.send(a.hostId, a.id, t, undefined, undefined, "queue")));
    const failed = results.filter((r) => r.status === "rejected").length;
    setBusy(false);
    setMsg(failed ? `${targets.length - failed}개 보냄, ${failed}개 실패` : `${targets.length}개에 보냈습니다`);
    if (!failed) (setText(""), onDone());
  };
  return (
    <div className="fav-bulk">
      <div className="fav-bulk-head">
        <strong className="small">선택한 {targets.length}개에 보내기</strong>
        <SnippetPicker onPick={(t) => setText(text.trim() ? `${text}\n${t}` : t)} />
      </div>
      <textarea value={text} rows={2} placeholder="같은 메시지를 모두에게 보냅니다 (작업 중이면 끝난 뒤에)" onChange={(e) => setText(e.target.value)} />
      <div className="fav-tools">
        <button type="button" className="button small primary" disabled={busy || !text.trim()} onClick={() => void send()}>
          {busy ? "보내는 중…" : "보내기"}
        </button>
        <button type="button" className="button small" onClick={onDone}>
          선택 해제
        </button>
        {msg ? <span className="muted small">{msg}</span> : null}
      </div>
    </div>
  );
}

const KIND_LABEL = { finished: "작업 끝남", error: "오류", permission: "권한 요청" } as const;
const ALL_KINDS = { finished: true, error: true, permission: true };

/** One favorite's 알릴 곳: the agent that hears about it, and which of 작업 끝남 / 오류 / 권한 요청. */
export function RouteEditor({ from, config, favorites, chats, save }: { from: string; config: FavoritesConfig; favorites: Agent[]; chats: Agent[]; save: (patch: Partial<FavoritesConfig>) => void }) {
  const routes = config.routes ?? [];
  const mine = routes.find((r) => r.from === from);
  const set = (next: FavoritesConfig["routes"][number] | null) => save({ routes: [...routes.filter((r) => r.from !== from), ...(next ? [next] : [])] });
  return (
    <span className="fav-route">
      <span className="muted small">끝나면 →</span>
      <select value={mine?.to ?? ""} onChange={(e) => set(e.target.value ? { from, to: e.target.value, kinds: mine?.kinds ?? ALL_KINDS } : null)} aria-label="알릴 에이전트">
        <option value="">알리지 않음</option>
        {chats.length ? (
          <optgroup label="대화창 에이전트">
            {chats.map((a) => (
              <option key={keyOf(a)} value={keyOf(a)}>
                {a.title || "(제목 없음)"}
              </option>
            ))}
          </optgroup>
        ) : null}
        <optgroup label="다른 즐겨찾기">
          {favorites
            .filter((a) => keyOf(a) !== from)
            .map((a) => (
              <option key={keyOf(a)} value={keyOf(a)}>
                {a.title || "(제목 없음)"}
              </option>
            ))}
        </optgroup>
      </select>
      {mine ? (
        <span className="fav-kinds compact" role="group" aria-label="알릴 일">
          {(Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>).map((k) => (
            <button key={k} type="button" className="hk-chip rec-chip-sm" aria-pressed={mine.kinds[k]} onClick={() => set({ ...mine, kinds: { ...mine.kinds, [k]: !mine.kinds[k] } })}>
              {KIND_LABEL[k]}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** 작업 끝남 / 오류 / 권한 요청: which changes go to the controllers. */
export function AlertKinds({ config, save, compact }: { config: FavoritesConfig; save: (patch: Partial<FavoritesConfig>) => void; compact?: boolean }) {
  const kinds = config.notifyKinds ?? { finished: true, error: true, permission: true };
  return (
    <span className={`fav-kinds ${compact ? "compact" : ""}`} role="group" aria-label="알릴 일">
      {(Object.keys(KIND_LABEL) as Array<keyof typeof KIND_LABEL>).map((k) => (
        <button
          key={k}
          type="button"
          className="hk-chip rec-chip-sm"
          aria-pressed={config.notify && kinds[k]}
          disabled={!config.notify}
          onClick={() => save({ notifyKinds: { ...kinds, [k]: !kinds[k] } })}
        >
          {KIND_LABEL[k]}
        </button>
      ))}
    </span>
  );
}

const OP_LABEL: Record<string, string> = { "*": "모든 동작", send: "보내기", stop: "멈추기", permission: "권한 응답" };

/** 알릴 곳 for every favorite at once, the wiki context of the open chat, and auto-allow rules. */
export function ControllerSettings({
  config,
  favorites,
  controllerKey,
  chats = [],
  nameOf,
}: {
  config: FavoritesConfig;
  favorites: Agent[];
  controllerKey: string | null;
  controllers: string[];
  chats?: Agent[];
  nameOf: (key: string) => string;
}) {
  const [error, setError] = useState<string | null>(null);
  const wiki = useRecords("wiki").items ?? [];
  const save = (patch: Partial<FavoritesConfig>) => void api.setFavoritesConfig(patch).catch((e) => setError((e as Error).message));
  const favName = (key: string) => (key === "*" ? "모든 즐겨찾기" : nameOf(key));
  const scope = controllerKey ? (config.scopes[controllerKey] ?? { agents: [], wiki: [] }) : null;
  const setScope = (next: { agents: string[]; wiki: string[] }) => controllerKey && save({ scopes: { ...config.scopes, [controllerKey]: next } });
  const toggle = (list: string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  const [rule, setRule] = useState({ op: "send", agent: "*", from: "*" });

  return (
    <details className="fav-settings">
      <summary>알림 · 규칙</summary>
      {error ? <p className="error small">{error}</p> : null}

      <section>
        <h3>누가 누구에게 알리나</h3>
        <p className="muted small">에이전트마다 받을 에이전트와 알릴 일을 고릅니다. 줄을 펼쳐서도 바꿀 수 있습니다. 5초 안의 일은 묶어서 보냅니다.</p>
        <ul className="fav-routes">
          {favorites.map((a) => (
            <li key={keyOf(a)}>
              <span className="fav-route-from">{a.title || "(제목 없음)"}</span>
              <RouteEditor from={keyOf(a)} config={config} favorites={favorites} chats={chats} save={save} />
            </li>
          ))}
        </ul>
      </section>

      {scope && controllerKey ? (
        <section>
          <h3>{nameOf(controllerKey)}에게 줄 위키 문서</h3>
          <p className="muted small">현황을 알려 줄 때 이 문서들을 함께 보냅니다. 각 에이전트의 메모도 같이 갑니다.</p>
          {wiki.length ? (
            <div className="fav-checks">
              {wiki.map((d) => (
                <label key={d.id} className="fav-check">
                  <input type="checkbox" checked={scope.wiki.includes(d.slug)} onChange={() => setScope({ ...scope, wiki: toggle(scope.wiki, d.slug) })} />
                  {d.title}
                </label>
              ))}
            </div>
          ) : (
            <p className="muted small">위키 문서가 없습니다.</p>
          )}
        </section>
      ) : null}

      <section>
        <h3>자동 허용 규칙</h3>
        <p className="muted small">맞는 요청은 실행을 누르지 않아도 바로 실행됩니다. 허브가 스스로 5번 넘게 이어 가면 규칙이 있어도 확인을 기다립니다.</p>
        {config.rules.length ? (
          <ul className="fav-rules">
            {config.rules.map((r) => (
              <li key={r.id}>
                <span>
                  <b>{favName(r.agent)}</b>에게 <b>{OP_LABEL[r.op]}</b> · {r.from === "*" ? "누가 요청하든" : `${nameOf(r.from)}의 요청`}
                </span>
                <button type="button" className="link-btn small" onClick={() => save({ rules: config.rules.filter((x) => x.id !== r.id) })}>
                  빼기
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="fav-inline">
          <select value={rule.agent} onChange={(e) => setRule({ ...rule, agent: e.target.value })} aria-label="대상">
            <option value="*">모든 즐겨찾기</option>
            {favorites.map((a) => (
              <option key={keyOf(a)} value={keyOf(a)}>
                {a.title || "(제목 없음)"}
              </option>
            ))}
          </select>
          <select value={rule.op} onChange={(e) => setRule({ ...rule, op: e.target.value })} aria-label="동작">
            {Object.entries(OP_LABEL).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <select value={rule.from} onChange={(e) => setRule({ ...rule, from: e.target.value })} aria-label="요청한 에이전트">
            <option value="*">누가 요청하든</option>
            {favorites.map((a) => (
              <option key={keyOf(a)} value={keyOf(a)}>
                {a.title || "(제목 없음)"}
              </option>
            ))}
          </select>
          <button type="button" className="button small" onClick={() => save({ rules: [...config.rules, { id: newId(), ...(rule as any) }] })}>
            규칙 추가
          </button>
        </div>
      </section>

    </details>
  );
}
