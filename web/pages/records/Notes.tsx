import { useEffect, useMemo, useState } from "react";
import { Markdown } from "../../components/Markdown";
import { href, navigate } from "../../router";
import { excerpt, matchesQuery, recordsApi, useRecords, type Note } from "../../records";
import { Empty, ListHeader, RecordsLayout, SaveState, SearchBox, ago, useAutosave } from "./layout";
import { wikiLinks } from "./Wiki";

/** 메모장: quick notes, pinned first. Typing saves on its own. */
export function NotesPage({ id }: { id: string | null }) {
  const { items, error, upsert, drop } = useRecords("notes");
  const [q, setQ] = useState("");
  const list = useMemo(
    () =>
      (items ?? [])
        .filter((n) => matchesQuery(q, n.title, n.body))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt)),
    [items, q],
  );
  const selected = items?.find((n) => n.id === id) ?? null;
  const create = () =>
    void recordsApi.addNote({ body: "" }).then((n) => {
      upsert(n);
      navigate({ page: "notes", id: n.id });
    });
  return (
    <RecordsLayout
      hasSelection={!!selected}
      list={
        <>
          <ListHeader
            title="메모장"
            count={items?.length}
            action={
              <button type="button" className="hk-btn hk-btn--primary hk-btn--sm" onClick={create}>
                새 메모
              </button>
            }
          />
          <SearchBox value={q} onChange={setQ} placeholder="제목과 내용 검색" />
          {error ? <p className="error small rec-pad">{error}</p> : null}
          {!items ? <p className="muted small rec-pad">불러오는 중…</p> : null}
          {items && !list.length ? (
            <Empty title={q ? "찾는 메모가 없습니다" : "아직 메모가 없습니다"} desc={q ? undefined : "떠오른 것을 바로 적어 두세요."} action={q ? <button className="hk-btn hk-btn--sm" onClick={() => setQ("")}>검색 지우기</button> : <button className="hk-btn hk-btn--sm" onClick={create}>새 메모</button>} />
          ) : null}
          <ul className="hk-list rec-rows">
            {list.map((n) => (
              <li key={n.id}>
                <a className="hk-list__item rec-row" href={href({ page: "notes", id: n.id })} aria-current={n.id === id ? "true" : undefined}>
                  <div className="hk-list__main">
                    <span className="hk-list__title">
                      {n.pinned ? <span className="rec-pin" aria-label="고정됨">📌</span> : null}
                      {n.title}
                    </span>
                    <span className="hk-list__meta">
                      {ago(n.updatedAt)}
                      {excerpt(n.body.replace(/^.*\n?/, ""), 60) ? ` · ${excerpt(n.body.replace(/^.*\n?/, ""), 60)}` : ""}
                    </span>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </>
      }
      detail={selected ? <NoteEditor key={selected.id} note={selected} onSaved={upsert} onDeleted={() => (drop(selected.id), navigate({ page: "notes", id: null }))} /> : <Empty title="메모를 고르거나 새로 만드세요" action={<button className="hk-btn hk-btn--sm" onClick={create}>새 메모</button>} />}
    />
  );
}

function NoteEditor({ note, onSaved, onDeleted }: { note: Note; onSaved: (n: Note) => void; onDeleted: () => void }) {
  const [title, setTitle] = useState(note.title === "새 메모" && !note.body ? "" : note.title);
  const [body, setBody] = useState(note.body);
  const [preview, setPreview] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { state, flush } = useAutosave(note.id, { title, body }, (v) => recordsApi.updateNote(note.id, v).then(onSaved));
  const wiki = useRecords("wiki").items ?? [];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") (e.preventDefault(), flush());
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });
  return (
    <div className="rec-editor">
      <div className="rec-detail-head">
        <a className="rec-back" href={href({ page: "notes", id: null })} aria-label="목록으로">
          ←
        </a>
        <input className="rec-title-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="제목 (선택)" aria-label="메모 제목" />
        <SaveState state={state} />
        <button
          type="button"
          className={`hk-btn hk-btn--ghost hk-btn--sm ${note.pinned ? "is-on" : ""}`}
          aria-pressed={note.pinned}
          onClick={() => void recordsApi.updateNote(note.id, { pinned: !note.pinned }).then(onSaved)}
        >
          {note.pinned ? "고정됨" : "고정"}
        </button>
        <button type="button" className="hk-btn hk-btn--ghost hk-btn--sm" aria-pressed={preview} onClick={() => (flush(), setPreview(!preview))}>
          {preview ? "편집" : "미리보기"}
        </button>
        {confirm ? (
          <>
            <button type="button" className="hk-btn hk-btn--danger hk-btn--sm" onClick={() => void recordsApi.remove("notes", note.id).then(onDeleted)}>
              삭제
            </button>
            <button type="button" className="hk-btn hk-btn--sm" onClick={() => setConfirm(false)}>
              취소
            </button>
          </>
        ) : (
          <button type="button" className="hk-btn hk-btn--ghost hk-btn--sm" onClick={() => setConfirm(true)} aria-label="메모 삭제">
            삭제
          </button>
        )}
      </div>
      {preview ? (
        <div className="rec-preview">{body.trim() ? <Markdown text={wikiLinks(body, wiki)} /> : <p className="muted">내용이 없습니다.</p>}</div>
      ) : (
        <textarea
          className="rec-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="무엇이든 바로 적어 보세요. 마크다운을 쓸 수 있고, 제목이 없으면 첫 줄이 제목이 됩니다."
          aria-label="메모 내용"
          autoFocus={!note.body}
          spellCheck={false}
        />
      )}
      <div className="rec-foot muted small">
        만든 때 {new Date(note.createdAt).toLocaleString("ko-KR")} · 고친 때 {ago(note.updatedAt)} · {body.length.toLocaleString()}자
      </div>
    </div>
  );
}
