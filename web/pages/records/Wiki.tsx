import { useEffect, useMemo, useState } from "react";
import { Markdown } from "../../components/Markdown";
import { href, navigate } from "../../router";
import { excerpt, matchesQuery, recordsApi, useRecords, type WikiDoc, type WikiVersion } from "../../records";
import { Empty, ListHeader, RecordsLayout, SaveState, SearchBox, ago, useAutosave } from "./layout";

/** Same rule as the server: letters (any script) and digits, dashes between. */
export function slugify(title: string): string {
  return (
    title
      .trim()
      .toLowerCase()
      .normalize("NFC")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "wiki"
  );
}

/** `[[문서 제목]]` or `[[문서 제목|보일 글]]` → Markdown links; missing documents get a "create" link. */
export function wikiLinks(content: string, docs: WikiDoc[]): string {
  return content.replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target: string, label?: string) => {
    const t = target.trim();
    const doc = docs.find((d) => d.title.toLowerCase() === t.toLowerCase() || d.slug === t || d.slug === slugify(t));
    const text = (label ?? t).trim();
    return doc ? `[${text}](#/wiki/${encodeURIComponent(doc.slug)})` : `[${text}](#/wiki/${encodeURIComponent(slugify(t))}?new=${encodeURIComponent(t)})`;
  });
}

/** Documents whose text links to `doc` with [[…]]. */
export function backlinks(doc: WikiDoc, docs: WikiDoc[]): WikiDoc[] {
  return docs.filter((d) => d.id !== doc.id && [...d.content.matchAll(/\[\[([^\]|\n]+)/g)].some((m) => {
    const t = m[1].trim().toLowerCase();
    return t === doc.title.toLowerCase() || t === doc.slug || slugify(t) === doc.slug;
  }));
}

/** 위키: documents with tags, [[links]] between them, and backlinks. */
export function WikiPage({ slug, edit }: { slug: string | null; edit: boolean }) {
  const { items, error, upsert, drop } = useRecords("wiki");
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("");
  const tags = useMemo(() => [...new Set((items ?? []).map((d) => d.tag).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ko")), [items]);
  const list = useMemo(
    () => (items ?? []).filter((d) => (!tag || d.tag === tag) && matchesQuery(q, d.title, d.tag, d.content)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [items, q, tag],
  );
  const selected = slug ? (items?.find((d) => d.slug === slug) ?? null) : null;
  const wanted = slug && items && !selected ? (new URLSearchParams(location.hash.split("?")[1] ?? "").get("new") ?? slug.replace(/-/g, " ")) : null;
  const create = (title: string) =>
    void recordsApi.addWiki({ title, tag: tag || undefined, content: "" }).then((d) => {
      upsert(d);
      navigate({ page: "wiki", slug: d.slug, edit: true });
    });
  return (
    <RecordsLayout
      hasSelection={!!slug}
      list={
        <>
          <ListHeader title="위키" count={items?.length} action={<NewDoc onCreate={create} />} />
          <SearchBox value={q} onChange={setQ} placeholder="위키 검색" />
          {tags.length ? (
            <div className="hk-chips hk-chips--scroll rec-chips" role="group" aria-label="태그">
              <button type="button" className="hk-chip rec-chip-sm" aria-pressed={!tag} onClick={() => setTag("")}>
                전체
              </button>
              {tags.map((t) => (
                <button key={t} type="button" className="hk-chip rec-chip-sm" aria-pressed={tag === t} onClick={() => setTag(tag === t ? "" : t)}>
                  #{t}
                </button>
              ))}
            </div>
          ) : null}
          {error ? <p className="error small rec-pad">{error}</p> : null}
          {!items ? <p className="muted small rec-pad">불러오는 중…</p> : null}
          {items && !list.length ? <Empty title={items.length ? "찾는 문서가 없습니다" : "아직 문서가 없습니다"} desc={items.length ? undefined : "정리해 둘 지식을 문서로 남기고 [[문서 이름]]으로 서로 이어 보세요."} /> : null}
          <ul className="hk-list rec-rows">
            {list.map((d) => (
              <li key={d.id}>
                <a className="hk-list__item rec-row" href={href({ page: "wiki", slug: d.slug })} aria-current={d.slug === slug ? "true" : undefined}>
                  <div className="hk-list__main">
                    <span className="hk-list__title">{d.title}</span>
                    <span className="hk-list__meta">
                      {d.tag ? `#${d.tag} · ` : ""}
                      {ago(d.updatedAt)}
                      {d.content ? ` · ${excerpt(d.content, 50)}` : ""}
                    </span>
                  </div>
                </a>
              </li>
            ))}
          </ul>
        </>
      }
      detail={
        selected ? (
          edit ? (
            <WikiEditor key={selected.id} doc={selected} docs={items ?? []} tags={tags} onSaved={upsert} />
          ) : (
            <WikiView key={selected.id} doc={selected} docs={items ?? []} onDeleted={() => (drop(selected.id), navigate({ page: "wiki", slug: null }))} onRestored={(d) => (upsert(d), d.slug !== selected.slug && location.replace(href({ page: "wiki", slug: d.slug })))} />
          )
        ) : wanted ? (
          <Empty title={`"${wanted}" 문서가 아직 없습니다`} action={<button className="hk-btn hk-btn--primary hk-btn--sm" onClick={() => create(wanted)}>이 이름으로 만들기</button>} />
        ) : (
          <Empty title="문서를 고르거나 새로 만드세요" desc="제목과 태그를 달고 마크다운으로 적습니다." />
        )
      }
    />
  );
}

function NewDoc({ onCreate }: { onCreate: (title: string) => void }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  if (!open)
    return (
      <button type="button" className="hk-btn hk-btn--primary hk-btn--sm" onClick={() => setOpen(true)}>
        새 문서
      </button>
    );
  return (
    <form
      className="rec-new"
      onSubmit={(e) => {
        e.preventDefault();
        if (title.trim()) (onCreate(title.trim()), setTitle(""), setOpen(false));
      }}
    >
      <input className="hk-input rec-input-sm" autoFocus value={title} onChange={(e) => setTitle(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setOpen(false)} placeholder="문서 제목" aria-label="새 문서 제목" />
      <button className="hk-btn hk-btn--primary hk-btn--sm" disabled={!title.trim()}>
        만들기
      </button>
    </form>
  );
}

function WikiView({ doc, docs, onDeleted, onRestored }: { doc: WikiDoc; docs: WikiDoc[]; onDeleted: () => void; onRestored: (d: WikiDoc) => void }) {
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState(false);
  const back = useMemo(() => backlinks(doc, docs), [doc, docs]);
  return (
    <div className="rec-editor">
      <div className="rec-detail-head">
        <a className="rec-back" href={href({ page: "wiki", slug: null })} aria-label="목록으로">
          ←
        </a>
        <h2 className="rec-doc-title">{doc.title}</h2>
        {doc.tag ? <span className="hk-badge">#{doc.tag}</span> : null}
        <span className="spacer" />
        <button type="button" className="hk-btn hk-btn--ghost hk-btn--sm" aria-pressed={history} onClick={() => setHistory(!history)}>
          이력
        </button>
        <a className="hk-btn hk-btn--sm" href={href({ page: "wiki", slug: doc.slug, edit: true })}>
          편집
        </a>
        {confirm ? (
          <>
            <button type="button" className="hk-btn hk-btn--danger hk-btn--sm" onClick={() => void recordsApi.remove("wiki", doc.id).then(onDeleted)}>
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
      {history ? <WikiHistory doc={doc} docs={docs} onRestored={(d) => (setHistory(false), onRestored(d))} /> : null}
      <article hidden={history} className="rec-preview rec-article" onDoubleClick={() => navigate({ page: "wiki", slug: doc.slug, edit: true })}>
        {doc.content.trim() ? <Markdown text={wikiLinks(doc.content, docs)} /> : <p className="muted">내용이 없습니다. 편집을 눌러 적어 보세요.</p>}
      </article>
      {back.length ? (
        <div className="rec-section rec-backlinks">
          <strong className="small">이 문서를 가리키는 문서</strong>
          <div className="hk-chips">
            {back.map((d) => (
              <a key={d.id} className="hk-chip rec-chip-sm" href={href({ page: "wiki", slug: d.slug })}>
                {d.title}
              </a>
            ))}
          </div>
        </div>
      ) : null}
      <div className="rec-foot muted small">
        만든 때 {new Date(doc.createdAt).toLocaleString("ko-KR")} · 고친 때 {ago(doc.updatedAt)} · 주소 #/wiki/{doc.slug}
      </div>
    </div>
  );
}

/** Earlier versions of a document (one per editing session); pick one to read it and put it back. */
function WikiHistory({ doc, docs, onRestored }: { doc: WikiDoc; docs: WikiDoc[]; onRestored: (d: WikiDoc) => void }) {
  const [versions, setVersions] = useState<WikiVersion[] | null>(null);
  const [pick, setPick] = useState<WikiVersion | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    recordsApi.wikiHistory(doc.id).then((r) => setVersions(r.versions), (e: Error) => setError(e.message));
  }, [doc.id, doc.updatedAt]);
  const restore = (v: WikiVersion) => void recordsApi.restoreWiki(doc.id, v.at).then(onRestored, (e: Error) => setError(e.message));
  return (
    <div className="rec-section rec-history">
      {error ? <p className="error small">{error}</p> : null}
      {!versions ? <p className="muted small">불러오는 중…</p> : null}
      {versions && !versions.length ? <p className="muted small">아직 이전 버전이 없습니다. 10분 넘게 쉬었다가 고치면 고치기 전 내용이 여기에 남습니다.</p> : null}
      {versions?.length ? (
        <ul className="hk-list rec-rows">
          {versions.map((v) => (
            <li key={v.at}>
              <button type="button" className="hk-list__item rec-row" aria-current={pick?.at === v.at ? "true" : undefined} onClick={() => setPick(pick?.at === v.at ? null : v)}>
                <div className="hk-list__main">
                  <span className="hk-list__title">{new Date(v.at).toLocaleString("ko-KR")}</span>
                  <span className="hk-list__meta">
                    {v.title !== doc.title ? `제목 "${v.title}" · ` : ""}
                    {v.content.trim() ? excerpt(v.content, 60) : "(빈 문서)"}
                  </span>
                </div>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {pick ? (
        <div className="rec-history-pick">
          <div className="rec-detail-head">
            <strong className="small">{new Date(pick.at).toLocaleString("ko-KR")} 버전</strong>
            <span className="spacer" />
            <button type="button" className="hk-btn hk-btn--primary hk-btn--sm" onClick={() => restore(pick)}>
              이 버전으로 되돌리기
            </button>
          </div>
          <article className="rec-preview rec-article">{pick.content.trim() ? <Markdown text={wikiLinks(pick.content, docs)} /> : <p className="muted">(빈 문서)</p>}</article>
        </div>
      ) : null}
    </div>
  );
}

function WikiEditor({ doc, docs, tags, onSaved }: { doc: WikiDoc; docs: WikiDoc[]; tags: string[]; onSaved: (d: WikiDoc) => void }) {
  const [title, setTitle] = useState(doc.title);
  const [tag, setTag] = useState(doc.tag);
  const [content, setContent] = useState(doc.content);
  const { state, flush } = useAutosave(doc.id, { title: title.trim() || doc.title, tag, content }, (v) =>
    recordsApi.updateWiki(doc.id, v).then((d) => {
      onSaved(d);
      // A new title gives a new address; keep editing at it.
      if (d.slug !== doc.slug) location.replace(href({ page: "wiki", slug: d.slug, edit: true }));
    }),
  );
  return (
    <div className="rec-editor">
      <div className="rec-detail-head">
        <input className="rec-title-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="제목" aria-label="문서 제목" />
        <input className="hk-input rec-input-sm rec-tag-input" list="wiki-tags" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="태그" aria-label="태그" />
        <datalist id="wiki-tags">
          {tags.map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        <SaveState state={state} />
        <a className="hk-btn hk-btn--primary hk-btn--sm" href={href({ page: "wiki", slug: doc.slug })} onClick={() => flush()}>
          완료
        </a>
      </div>
      <div className="rec-split">
        <textarea
          className="rec-body"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder={"마크다운으로 적으세요. 다른 문서는 [[문서 이름]]으로 연결합니다."}
          aria-label="문서 내용"
          autoFocus
          spellCheck={false}
        />
        <div className="rec-preview rec-article" aria-label="미리보기">
          {content.trim() ? <Markdown text={wikiLinks(content, docs)} /> : <p className="muted">미리보기</p>}
        </div>
      </div>
    </div>
  );
}
