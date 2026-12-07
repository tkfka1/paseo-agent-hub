import { useMemo, useState } from "react";
import { Markdown } from "../../components/Markdown";
import { useStored } from "../../hooks";
import { href, navigate } from "../../router";
import { IDEA_STATUS, excerpt, matchesQuery, recordsApi, useRecords, type Idea, type IdeaStatus } from "../../records";
import { Empty, ListHeader, RecordsLayout, SaveState, SearchBox, ago, useAutosave } from "./layout";
import { wikiLinks } from "./Wiki";

const ORDER: IdeaStatus[] = ["open", "active", "done", "archived"];

/** 아이디어: ideas with a status and a category, and comments to grow them over time. */
export function IdeasPage({ id }: { id: string | null }) {
  const { items, error, upsert, drop } = useRecords("ideas");
  const [q, setQ] = useState("");
  const [filter, setFilter] = useStored<{ status: IdeaStatus | "all"; category: string }>("ideas-filter", { status: "all", category: "" });
  const categories = useMemo(() => [...new Set((items ?? []).map((i) => i.category))].sort((a, b) => a.localeCompare(b, "ko")), [items]);
  const counts = useMemo(() => Object.fromEntries(ORDER.map((s) => [s, (items ?? []).filter((i) => i.status === s).length])) as Record<IdeaStatus, number>, [items]);
  const list = useMemo(
    () =>
      (items ?? [])
        .filter((i) => (filter.status === "all" ? i.status !== "archived" : i.status === filter.status))
        .filter((i) => !filter.category || i.category === filter.category)
        .filter((i) => matchesQuery(q, i.title, i.body, i.category, ...i.comments.map((c) => c.body)))
        .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || b.updatedAt.localeCompare(a.updatedAt)),
    [items, q, filter],
  );
  const selected = items?.find((i) => i.id === id) ?? null;
  const create = () =>
    void recordsApi.addIdea({ title: "새 아이디어", category: filter.category || undefined, status: filter.status !== "all" ? filter.status : undefined }).then((i) => {
      upsert(i);
      navigate({ page: "ideas", id: i.id });
    });
  return (
    <RecordsLayout
      hasSelection={!!selected}
      list={
        <>
          <ListHeader
            title="아이디어"
            count={items?.length}
            action={
              <button type="button" className="hk-btn hk-btn--primary hk-btn--sm" onClick={create}>
                새 아이디어
              </button>
            }
          />
          <SearchBox value={q} onChange={setQ} placeholder="아이디어 검색" />
          <div className="hk-chips hk-chips--scroll rec-chips" role="group" aria-label="상태">
            <button type="button" className="hk-chip" aria-pressed={filter.status === "all"} onClick={() => setFilter({ ...filter, status: "all" })}>
              모두 <span className="hk-chip__count">{(items ?? []).filter((i) => i.status !== "archived").length}</span>
            </button>
            {ORDER.map((s) => (
              <button key={s} type="button" className="hk-chip" aria-pressed={filter.status === s} onClick={() => setFilter({ ...filter, status: filter.status === s ? "all" : s })}>
                {IDEA_STATUS[s].label} <span className="hk-chip__count">{counts[s]}</span>
              </button>
            ))}
          </div>
          {categories.length > 1 ? (
            <div className="hk-chips hk-chips--scroll rec-chips" role="group" aria-label="분류">
              {categories.map((c) => (
                <button key={c} type="button" className="hk-chip rec-chip-sm" aria-pressed={filter.category === c} onClick={() => setFilter({ ...filter, category: filter.category === c ? "" : c })}>
                  {c}
                </button>
              ))}
            </div>
          ) : null}
          {error ? <p className="error small rec-pad">{error}</p> : null}
          {!items ? <p className="muted small rec-pad">불러오는 중…</p> : null}
          {items && !list.length ? (
            <Empty
              title={items.length ? "조건에 맞는 아이디어가 없습니다" : "아직 아이디어가 없습니다"}
              action={
                items.length ? (
                  <button className="hk-btn hk-btn--sm" onClick={() => (setQ(""), setFilter({ status: "all", category: "" }))}>
                    필터 해제
                  </button>
                ) : (
                  <button className="hk-btn hk-btn--sm" onClick={create}>
                    새 아이디어
                  </button>
                )
              }
            />
          ) : null}
          <ul className="hk-list rec-rows">
            {list.map((i) => (
              <li key={i.id}>
                <a className={`hk-list__item rec-row idea-${i.status}`} href={href({ page: "ideas", id: i.id })} aria-current={i.id === id ? "true" : undefined}>
                  <div className="hk-list__main">
                    <span className="hk-list__title">{i.title}</span>
                    <span className="hk-list__meta">
                      {i.category} · {ago(i.updatedAt)}
                      {i.comments.length ? ` · 💬 ${i.comments.length}` : ""}
                      {i.body ? ` · ${excerpt(i.body, 50)}` : ""}
                    </span>
                  </div>
                  <span className={`hk-badge ${IDEA_STATUS[i.status].badge}`}>{IDEA_STATUS[i.status].label}</span>
                </a>
              </li>
            ))}
          </ul>
        </>
      }
      detail={
        selected ? (
          <IdeaDetail key={selected.id} idea={selected} categories={categories} onSaved={upsert} onDeleted={() => (drop(selected.id), navigate({ page: "ideas", id: null }))} />
        ) : (
          <Empty title="아이디어를 고르거나 새로 적으세요" desc="생각, 배경, 다음 할 일을 적고 댓글로 키워 가세요." action={<button className="hk-btn hk-btn--sm" onClick={create}>새 아이디어</button>} />
        )
      }
    />
  );
}

function IdeaDetail({ idea, categories, onSaved, onDeleted }: { idea: Idea; categories: string[]; onSaved: (i: Idea) => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(idea.title === "새 아이디어" ? "" : idea.title);
  const [category, setCategory] = useState(idea.category === "미분류" ? "" : idea.category);
  const [body, setBody] = useState(idea.body);
  const [editing, setEditing] = useState(!idea.body);
  const [comment, setComment] = useState("");
  const [confirm, setConfirm] = useState(false);
  const { state, flush } = useAutosave(idea.id, { title: title || "아이디어", category, body }, (v) => recordsApi.updateIdea(idea.id, v).then(onSaved));
  const setStatus = (status: IdeaStatus) => void recordsApi.updateIdea(idea.id, { status }).then(onSaved);
  const addComment = () => {
    const text = comment.trim();
    if (!text) return;
    setComment("");
    void recordsApi.addComment(idea.id, text).then(onSaved);
  };
  const wiki = useRecords("wiki").items ?? [];
  return (
    <div className="rec-editor rec-editor--idea">
      <div className="rec-detail-head">
        <a className="rec-back" href={href({ page: "ideas", id: null })} aria-label="목록으로">
          ←
        </a>
        <input className="rec-title-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="아이디어 제목" aria-label="아이디어 제목" autoFocus={!title} />
        <SaveState state={state} />
        {confirm ? (
          <>
            <button type="button" className="hk-btn hk-btn--danger hk-btn--sm" onClick={() => void recordsApi.remove("ideas", idea.id).then(onDeleted)}>
              삭제
            </button>
            <button type="button" className="hk-btn hk-btn--sm" onClick={() => setConfirm(false)}>
              취소
            </button>
          </>
        ) : (
          <button type="button" className="hk-btn hk-btn--ghost hk-btn--sm" onClick={() => setConfirm(true)}>
            삭제
          </button>
        )}
      </div>
      <div className="rec-props">
        <div className="segmented rec-status" role="radiogroup" aria-label="상태">
          {ORDER.map((s) => (
            <button key={s} type="button" role="radio" aria-checked={idea.status === s} className={idea.status === s ? "active" : ""} onClick={() => setStatus(s)}>
              {IDEA_STATUS[s].label}
            </button>
          ))}
        </div>
        <label className="rec-prop">
          <span className="muted small">분류</span>
          <input className="hk-input rec-input-sm" list="idea-categories" value={category} onChange={(e) => setCategory(e.target.value)} placeholder="미분류" />
          <datalist id="idea-categories">
            {categories.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </label>
      </div>
      <div className="rec-section">
        <div className="rec-section-head">
          <strong>내용</strong>
          <button type="button" className="hk-btn hk-btn--ghost hk-btn--sm" onClick={() => (flush(), setEditing(!editing))}>
            {editing ? "미리보기" : "편집"}
          </button>
        </div>
        {editing ? (
          <textarea className="rec-body rec-body-sm" value={body} onChange={(e) => setBody(e.target.value)} placeholder="핵심 생각, 배경, 다음 할 일을 정리해 보세요. 마크다운을 쓸 수 있습니다." aria-label="아이디어 내용" />
        ) : (
          <div className="rec-preview" onDoubleClick={() => setEditing(true)} title="두 번 눌러 편집">
            {body.trim() ? <Markdown text={wikiLinks(body, wiki)} /> : <p className="muted">내용이 없습니다. 편집을 눌러 적어 보세요.</p>}
          </div>
        )}
      </div>
      <div className="rec-section">
        <div className="rec-section-head">
          <strong>덧붙인 메모</strong>
          <span className="muted small">{idea.comments.length}</span>
        </div>
        <ol className="rec-comments">
          {idea.comments.map((c) => (
            <li key={c.id}>
              <div className="rec-comment-body">
                <Markdown text={wikiLinks(c.body, wiki)} />
              </div>
              <div className="rec-comment-meta muted small">
                {ago(c.createdAt)}
                <button type="button" className="link-btn small" onClick={() => void recordsApi.removeComment(idea.id, c.id).then(onSaved)} aria-label="메모 지우기">
                  지우기
                </button>
              </div>
            </li>
          ))}
        </ol>
        <div className="rec-comment-form">
          <textarea
            className="hk-textarea"
            rows={2}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            onKeyDown={(e) => (e.metaKey || e.ctrlKey) && e.key === "Enter" && (e.preventDefault(), addComment())}
            placeholder="생각이 이어지면 여기에 덧붙이세요 (Ctrl+Enter)"
            aria-label="덧붙일 메모"
          />
          <button type="button" className="hk-btn hk-btn--sm" disabled={!comment.trim()} onClick={addComment}>
            덧붙이기
          </button>
        </div>
      </div>
      <div className="rec-foot muted small">
        만든 때 {new Date(idea.createdAt).toLocaleString("ko-KR")} · 고친 때 {ago(idea.updatedAt)}
      </div>
    </div>
  );
}
