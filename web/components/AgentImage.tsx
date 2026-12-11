import { createContext, useContext, useState } from "react";
import { Modal } from "./Modal";

/** The agent whose files a reply's images come from (set around a chat; absent elsewhere). */
export const ImageSource = createContext<{ hostId: string; agentId: string; cwd: string } | null>(null);

export const IMAGE_PATH = /\.(png|jpe?g|gif|webp|avif)$/i;

/**
 * Where an image in a reply can be loaded from: data: URLs as they are, files of the agent's
 * working folder through the hub (relative paths, or absolute ones inside the folder). Anything
 * else (other folders, other sites) returns null: the hub only serves the agent's own folder and
 * does not load images from other sites.
 */
export function imageUrl(src: string, ctx: { hostId: string; agentId: string; cwd: string } | null): string | null {
  const s = src.trim().replace(/^<|>$/g, "");
  if (/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(s)) return s;
  // file:// and ChatGPT-style sandbox: links point at a file on the host.
  const local = s.replace(/^(file:\/\/|sandbox:)/i, "");
  // Any other scheme (https:, javascript:, …) is not a file of the agent. "C:\x" is a Windows path.
  if (!ctx || /^[a-z][a-z0-9+.-]+:/i.test(local)) return null;
  let path = local.replace(/[?#].*$/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep it as written */
  }
  const root = ctx.cwd.replace(/[\\/]+$/, "");
  const abs = /^([a-zA-Z]:)?[\\/]/.test(path);
  if (abs) {
    const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
    if (!norm(path).startsWith(`${norm(root)}/`)) {
      // Outside the folder: the hub reads it only because the agent's own reply names it (and only an image).
      if (path.split(/[\\/]/).includes("..") || !IMAGE_PATH.test(path)) return null;
      return `./api/hosts/${encodeURIComponent(ctx.hostId)}/agents/${encodeURIComponent(ctx.agentId)}/image?path=${encodeURIComponent(path)}`;
    }
    path = path.slice(root.length + 1);
  }
  path = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!path || path.split("/").includes("..")) return null;
  return `./api/hosts/${encodeURIComponent(ctx.hostId)}/agents/${encodeURIComponent(ctx.agentId)}/file/raw?path=${encodeURIComponent(path)}`;
}

/** A picture an agent put in its reply (![설명](경로)). Click to see it large. */
export function AgentImage({ src, alt }: { src: string; alt: string }) {
  const ctx = useContext(ImageSource);
  const url = imageUrl(src, ctx);
  const [failed, setFailed] = useState(false);
  const [zoom, setZoom] = useState(false);
  if (!url)
    return /^https?:\/\//i.test(src) ? (
      <a href={src} target="_blank" rel="noreferrer noopener" className="md-image-link">
        이미지: {alt || src}
      </a>
    ) : (
      <span className="md-image-missing" title={src}>
        이미지 {alt ? `"${alt}" ` : ""}({src}): 이 경로는 열 수 없습니다
      </span>
    );
  if (failed)
    return (
      <span className="md-image-missing" title={src}>
        이미지를 열 수 없습니다: {src}
      </span>
    );
  return (
    <>
      <button type="button" className="md-image" onClick={() => setZoom(true)} title={alt || src} aria-label={`${alt || "이미지"} 크게 보기`}>
        <img src={url} alt={alt} loading="lazy" onError={() => setFailed(true)} />
      </button>
      {zoom ? (
        <Modal className="image-zoom" label="이미지 크게 보기" closeOnClick onClose={() => setZoom(false)}>
          <img src={url} alt={alt} />
        </Modal>
      ) : null}
    </>
  );
}

/** `out/chart.png` in a reply: the path, and a 보기 button that opens the picture when it is in the agent's folder. */
export function ImagePathPreview({ path }: { path: string }) {
  const ctx = useContext(ImageSource);
  const url = IMAGE_PATH.test(path) ? imageUrl(path, ctx) : null;
  const [zoom, setZoom] = useState(false);
  if (!url) return null;
  return (
    <>
      <button type="button" className="md-image-peek" onClick={() => setZoom(true)} title="이미지 보기" aria-label={`${path} 보기`}>
        보기
      </button>
      {zoom ? (
        <Modal className="image-zoom" label="이미지 크게 보기" closeOnClick onClose={() => setZoom(false)}>
          <img src={url} alt={path} />
        </Modal>
      ) : null}
    </>
  );
}
