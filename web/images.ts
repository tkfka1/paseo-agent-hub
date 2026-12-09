/**
 * Pictures are made smaller in the browser before they are sent. A phone photo is 4 to 10 MB, goes up
 * as text (a third larger), and then once more from the hub to the host; the agents shrink anything
 * bigger than about 1500 to 2000 pixels themselves, so the extra bytes only cost time.
 */
export interface Prepared {
  mimeType: string;
  /** base64, without the data: prefix */
  data: string;
  /** data URL for showing it in the box */
  url: string;
  /** a small JPEG preview the hub keeps (Paseo does not record inline images), or "" */
  thumb: string;
  /** True when what is sent is a smaller version of `file`. */
  shrunk: boolean;
  /** The picture as it was picked, for sending the original instead. */
  file: File;
}

/** The largest original the hub accepts per picture (see the send route). */
export const ORIGINAL_MAX_BYTES = 10 * 1024 * 1024;

/** The picture as picked, or null when it is too large to send as it is. */
export async function originalOf(p: Prepared): Promise<{ mimeType: string; data: string } | null> {
  if (!p.shrunk) return { mimeType: p.mimeType, data: p.data };
  if (p.file.size > ORIGINAL_MAX_BYTES) return null;
  return split(await readAsDataUrl(p.file));
}

export const MAX_SIDE = 2048;
/** Pictures at or under this size (and MAX_SIDE) are sent as they are. */
export const KEEP_BYTES = 1_500_000;

/** The size to draw at: the longest side at most `max`, never enlarged. */
export function fitSize(width: number, height: number, max = MAX_SIDE): { width: number; height: number; scale: number } {
  const scale = Math.min(1, max / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

const readAsDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("읽을 수 없습니다"));
    reader.readAsDataURL(blob);
  });

const split = (url: string) => ({ mimeType: url.slice(5, url.indexOf(";")), data: url.slice(url.indexOf(",") + 1) });

/** A JPEG preview (longest side 360px) of what is on a canvas or bitmap; "" when it would be large. */
function previewOf(source: CanvasImageSource, width: number, height: number): string {
  const { width: w, height: h } = fitSize(width, height, 360);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  const out = canvas.toDataURL("image/jpeg", 0.8);
  return out.length < 120_000 ? out : "";
}

/** Reads a picked picture, shrinking it when it is large. Falls back to the original if the browser cannot decode it. */
export async function prepareImage(file: File): Promise<Prepared> {
  const original = async (): Promise<Prepared> => {
    if (file.size > 10 * 1024 * 1024) throw new Error("이미지는 10MB까지");
    const url = await readAsDataUrl(file);
    return { ...split(url), url, thumb: await thumbFromUrl(url), shrunk: false, file };
  };
  // Animated pictures stay as they are.
  if (file.type === "image/gif") return original();
  let bitmap: ImageBitmap;
  try {
    // "from-image" applies the camera's rotation, so a portrait photo is not sent sideways.
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    return original();
  }
  try {
    const { width, height, scale } = fitSize(bitmap.width, bitmap.height);
    if (scale === 1 && file.size <= KEEP_BYTES) {
      const url = await readAsDataUrl(file);
      return { ...split(url), url, thumb: previewOf(bitmap, bitmap.width, bitmap.height), shrunk: false, file };
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return await original();
    ctx.drawImage(bitmap, 0, 0, width, height);
    // Screenshots stay PNG (text stays sharp) when that is small enough; photos become JPEG.
    let url = file.type === "image/png" ? canvas.toDataURL("image/png") : "";
    if (!url || url.length > KEEP_BYTES * 1.37) {
      ctx.globalCompositeOperation = "destination-over"; // transparent parts become white, not black
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, width, height);
      url = canvas.toDataURL("image/jpeg", 0.85);
    }
    // Already small and nothing was resized: the original is the better one.
    if (scale === 1 && url.length > file.size * 1.37 && file.size <= 10 * 1024 * 1024) return await original();
    return { ...split(url), url, thumb: previewOf(canvas, width, height), shrunk: true, file };
  } finally {
    bitmap.close();
  }
}

function thumbFromUrl(url: string): Promise<string> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(previewOf(img, img.width, img.height));
    img.onerror = () => resolve("");
    img.src = url;
  });
}
