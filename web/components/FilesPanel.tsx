import { useEffect, useMemo, useRef, useState } from "react";
import { api, type FileEntry } from "../api";
import { CopyButton } from "./Copy";

const size = (n?: number) =>
  n == null ? "" : n < 1024 ? `${n} B` : n < 1024 ** 2 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 ** 2).toFixed(1)} MB`;
const NOISY = new Set([".git", "node_modules", ".next", "dist", "build", ".cache", "__pycache__", ".venv", "target"]);

/** The agent's working folder: browse folders, preview text and images, download anything. */
export function FilesPanel({ hostId, agentId, onClose }: { hostId: string; agentId: string; onClose?: () => void }) {
  const [path, setPath] = useState(".");
  const [list, setList] = useState<{ root: string; entries: FileEntry[] } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let live = true;
    setError(null);
    setList(null);
    // The 이 폴더에서 찾기 text is for the folder it was typed in.
    setFilter("");
    api
      .files(hostId, agentId, path)
      .then((r) => live && setList({ root: r.root, entries: r.entries }))
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [hostId, agentId, path]);

  const entries = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (list?.entries ?? [])
      .filter((e) => hidden || !e.name.startsWith("."))
      .filter((e) => !q || e.name.toLowerCase().includes(q))
      .sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
  }, [list, hidden, filter]);

  const crumbs = path === "." ? [] : path.split("/").filter(Boolean);
  if (open) return <FileView hostId={hostId} agentId={agentId} path={open} onBack={() => setOpen(null)} onClose={onClose} />;
  return (
    <div className="files-panel">
      <div className="files-head">
        <nav className="files-crumbs" aria-label="경로">
          <button type="button" className="link-btn" onClick={() => setPath(".")} title={list?.root}>
            {list?.root.split("/").filter(Boolean).pop() ?? "작업 폴더"}
          </button>
          {crumbs.map((c, i) => (
            <span key={i}>
              <span className="muted"> / </span>
              <button type="button" className="link-btn" onClick={() => setPath(crumbs.slice(0, i + 1).join("/"))}>
                {c}
              </button>
            </span>
          ))}
        </nav>
        <span className="spacer" />
        {onClose ? (
<button type="button" className="pane-icon" title="닫기" aria-label="파일 닫기" onClick={onClose}>
          ×
        </button>
) : null}
      </div>
      <div className="files-tools">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="이 폴더에서 찾기" />
        <label className="check small">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} /> 숨김 파일
        </label>
      </div>
      <div className="files-list" role="list">
        {path !== "." ? (
          <button type="button" className="file-row" onClick={() => setPath(crumbs.slice(0, -1).join("/") || ".")}>
            <span className="file-icon">↩</span>
            <span className="file-name">..</span>
          </button>
        ) : null}
        {error ? <p className="error small">{error}</p> : null}
        {!list && !error ? <p className="muted small">불러오는 중…</p> : null}
        {list && !entries.length ? <p className="muted small">비어 있음</p> : null}
        {entries.map((e) => (
          <button
            key={e.path}
            type="button"
            role="listitem"
            className={`file-row ${e.kind === "directory" ? "dir" : ""} ${NOISY.has(e.name) ? "noisy" : ""}`}
            onClick={() => (e.kind === "directory" ? setPath(e.path) : setOpen(e.path))}
            title={e.path}
          >
            <span className="file-icon" aria-hidden="true">
              {e.kind === "directory" ? "📁" : "📄"}
            </span>
            <span className="file-name">{e.name}</span>
            <span className="file-size muted small">{e.kind === "directory" ? "" : size(e.size)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function FileView({ hostId, agentId, path, onBack, onClose }: { hostId: string; agentId: string; path: string; onBack: () => void; onClose?: () => void }) {
  const [file, setFile] = useState<Awaited<ReturnType<typeof api.file>> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [find, setFind] = useState<string | null>(null);
  const [hit, setHit] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    api
      .file(hostId, agentId, path)
      .then((f) => live && setFile(f))
      .catch((e) => live && setError((e as Error).message));
    return () => {
      live = false;
    };
  }, [hostId, agentId, path]);
  const lines = file?.text?.split("\n") ?? [];
  const needle = find?.trim().toLowerCase() ?? "";
  const hits = useMemo(() => (needle ? lines.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [i] : [])) : []), [needle, file]);
  const at = hits.length ? ((hit % hits.length) + hits.length) % hits.length : -1;
  // The current hit in view, as you type and with Enter / Shift+Enter.
  useEffect(() => {
    if (at < 0) return;
    body.current?.querySelector(`[data-ln="${hits[at]}"]`)?.scrollIntoView({ block: "center" });
  }, [at, hits]);
  const kind = file?.kind === "binary" ? (VIDEO.test(path) ? "video" : AUDIO.test(path) ? "audio" : PDF.test(path) ? "pdf" : "binary") : file?.kind;
  return (
    <div className="files-panel">
      <div className="files-head">
        <button type="button" className="pane-icon" title="목록으로" aria-label="목록으로" onClick={onBack}>
          ←
        </button>
        <strong className="file-title" title={path}>
          {path.split("/").pop()}
        </strong>
        <span className="muted small">{file ? size(file.size) : ""}</span>
        <span className="spacer" />
        {file?.kind === "text" ? (
          <>
            <button type="button" className={`pane-icon ${find !== null ? "on" : ""}`} title="파일 안에서 찾기" aria-label="파일 안에서 찾기" onClick={() => setFind(find === null ? "" : null)}>
              ⌕
            </button>
            <button type="button" className={`pane-icon small-text ${wrap ? "on" : ""}`} title="줄바꿈" onClick={() => setWrap(!wrap)}>
              ↵
            </button>
            <CopyButton text={file.text ?? ""} label="복사" />
          </>
        ) : null}
        <a className="pane-icon" href={api.fileRawUrl(hostId, agentId, path, true)} title="내려받기" aria-label="내려받기" download>
          ⤓
        </a>
        {onClose ? (
<button type="button" className="pane-icon" title="닫기" aria-label="파일 닫기" onClick={onClose}>
          ×
        </button>
) : null}
      </div>
      {find !== null && file?.kind === "text" ? (
        <div className="file-find">
          <input
            autoFocus
            type="search"
            value={find}
            placeholder="찾기"
            aria-label="파일 안에서 찾기"
            onChange={(e) => (setFind(e.target.value), setHit(0))}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.preventDefault(), setHit((h) => h + (e.shiftKey ? -1 : 1)));
              if (e.key === "Escape") setFind(null);
            }}
          />
          <span className="muted small file-find-count">{needle ? (hits.length ? `${at + 1}/${hits.length}` : "없음") : ""}</span>
          <button type="button" className="pane-icon" title="이전" aria-label="이전" disabled={!hits.length} onClick={() => setHit((h) => h - 1)}>
            ↑
          </button>
          <button type="button" className="pane-icon" title="다음" aria-label="다음" disabled={!hits.length} onClick={() => setHit((h) => h + 1)}>
            ↓
          </button>
        </div>
      ) : null}
      <div className="file-body" ref={body}>
        {error ? <p className="error small">{error}</p> : null}
        {!file && !error ? <p className="muted small">불러오는 중…</p> : null}
        {file?.kind === "image" ? <img className="file-image" src={api.fileRawUrl(hostId, agentId, path)} alt={path} /> : null}
        {kind === "video" ? (
          // Through the media route: it answers byte ranges, which Safari needs to play a video.
          <video className="file-video" src={api.mediaUrl(hostId, agentId, path)} controls playsInline preload="metadata" />
        ) : null}
        {kind === "audio" ? <audio className="file-audio" src={api.mediaUrl(hostId, agentId, path)} controls preload="metadata" /> : null}
        {kind === "pdf" ? (
          <>
            <iframe className="file-pdf" src={api.fileRawUrl(hostId, agentId, path)} title={path} />
            <a className="button small file-pdf-open" href={api.fileRawUrl(hostId, agentId, path)} target="_blank" rel="noopener">
              새 창에서 열기
            </a>
          </>
        ) : null}
        {kind === "binary" ? (
          <p className="muted small">
            미리 볼 수 없는 파일입니다 ({file?.mime}). 위의 ⤓로 내려받을 수 있습니다.
          </p>
        ) : null}
        {file?.kind === "text" ? (
          <pre className={`file-text ${wrap ? "wrap" : ""}`}>
            {lines.map((l, i) => (
              <div key={i} className={`file-line ${at >= 0 && hits[at] === i ? "hit" : ""}`} data-ln={i}>
                <span className="ln">{i + 1}</span>
                <span className="lc">{needle && l.toLowerCase().includes(needle) ? <Marked text={l} needle={needle} /> : l || " "}</span>
              </div>
            ))}
            {file.truncated ? <div className="muted small file-more">… 1MB까지만 표시했습니다. 전체는 내려받아 보세요.</div> : null}
          </pre>
        ) : null}
      </div>
    </div>
  );
}

const VIDEO = /\.(webm|mp4|m4v|mov)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const PDF = /\.pdf$/i;

/** A line with each match of `needle` (already lower-cased) marked. */
function Marked({ text, needle }: { text: string; needle: string }) {
  const out: React.ReactNode[] = [];
  const low = text.toLowerCase();
  let from = 0;
  for (let i = low.indexOf(needle); i >= 0; i = low.indexOf(needle, i + needle.length)) {
    out.push(text.slice(from, i), <mark key={i}>{text.slice(i, i + needle.length)}</mark>);
    from = i + needle.length;
  }
  out.push(text.slice(from));
  return <>{out}</>;
}
