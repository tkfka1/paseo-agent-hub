import { useEffect, useState } from "react";
import { api, type PaseoNotes } from "../api";
import { Markdown } from "../components/Markdown";
import { HUB_NOTES } from "../patchnotes";

type Tab = "hub" | "paseo";

const day = (iso: string) => (iso ? new Date(iso).toLocaleDateString("ko-KR", { year: "numeric", month: "numeric", day: "numeric" }) : "");

function PaseoTab() {
  const [notes, setNotes] = useState<PaseoNotes | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.paseoNotes().then(setNotes).catch((e) => setError((e as Error).message));
  }, []);
  if (error) return <p className="error small">{error}</p>;
  if (!notes) return <p className="muted small">불러오는 중…</p>;
  if (!notes.releases.length) return <p className="muted small">Paseo 릴리스 노트를 가져오지 못했습니다{notes.error ? `: ${notes.error}` : ""}.</p>;
  return (
    <>
      {notes.stale ? <p className="muted small">지금은 GitHub에 닿지 못해 마지막으로 받은 내용을 보여줍니다.</p> : null}
      {notes.releases.map((r, i) => (
        <details key={r.tag} className="note-release" open={i === 0}>
          <summary>
            <strong>v{r.version}</strong>
            <span className="muted small"> · {day(r.date)}</span>
            <a className="small note-link" href={r.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
              GitHub
            </a>
          </summary>
          <div className="note-body">{r.body.trim() ? <Markdown text={r.body} /> : <p className="muted small">내용 없음</p>}</div>
        </details>
      ))}
    </>
  );
}

/** 설정 → 패치노트: what changed in the hub, and in Paseo. */
export function PatchNotes() {
  const [tab, setTab] = useState<Tab>("hub");
  return (
    <div className="page narrow">
      <div className="page-header">
        <h1 className="hk-visually-hidden">패치노트</h1>
        <div className="segmented" role="tablist">
          {(["hub", "paseo"] as const).map((t) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? "active" : ""} onClick={() => setTab(t)}>
              {t === "hub" ? "에이전트허브" : "Paseo"}
            </button>
          ))}
        </div>
      </div>
      {tab === "hub" ? (
        HUB_NOTES.map((n, i) => (
          <details key={n.date + n.title} className="note-release" open={i === 0}>
            <summary>
              <strong>{n.date}</strong>
              <span className="muted"> · {n.title}</span>
            </summary>
            <ul className="note-body">
              {n.items.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </details>
        ))
      ) : (
        <PaseoTab />
      )}
    </div>
  );
}
