/**
 * Scrolls while something is dragged near the top or bottom edge of a scroll area, so a card can
 * be carried to a group that is off screen. Inner areas (a group's card list) scroll first; when
 * one cannot go further, the next scrollable ancestor takes over. Native drag and drop does not
 * do this for inner scroll areas.
 */
const EDGE = 70;
const MAX_STEP = 22;

function scrollables(x: number, y: number): HTMLElement[] {
  const out: HTMLElement[] = [];
  for (let el = document.elementFromPoint(x, y) as HTMLElement | null; el; el = el.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 1) out.push(el);
  }
  const root = document.scrollingElement as HTMLElement | null;
  if (root && root.scrollHeight > root.clientHeight + 1 && !out.includes(root)) out.push(root);
  return out;
}

function stepFor(box: HTMLElement, y: number): number {
  const rect = box === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : box.getBoundingClientRect();
  const top = Math.max(rect.top, 0);
  const bottom = Math.min(rect.bottom, window.innerHeight);
  const edge = Math.min(EDGE, (bottom - top) / 3);
  if (y < top + edge && box.scrollTop > 0) return -Math.ceil(((top + edge - y) / edge) * MAX_STEP);
  if (y > bottom - edge && box.scrollTop + box.clientHeight < box.scrollHeight - 1) return Math.ceil(((y - (bottom - edge)) / edge) * MAX_STEP);
  return 0;
}

export function installDragScroll(): () => void {
  let x = 0;
  let y = 0;
  let active = false;
  let frame = 0;
  let last = 0;
  function stop() {
    active = false;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }
  const tick = () => {
    frame = 0;
    // dragover fires every ~50ms while dragging inside the page; silence means it left.
    if (!active || performance.now() - last > 250) return stop();
    for (const box of scrollables(x, y)) {
      const step = stepFor(box, y);
      if (step) {
        box.scrollBy(0, step);
        break;
      }
    }
    frame = requestAnimationFrame(tick);
  };
  const onOver = (e: DragEvent) => {
    x = e.clientX;
    y = e.clientY;
    last = performance.now();
    if (!active) {
      active = true;
      frame ||= requestAnimationFrame(tick);
    }
  };
  document.addEventListener("dragover", onOver);
  document.addEventListener("dragend", stop);
  document.addEventListener("drop", stop);
  return () => {
    stop();
    document.removeEventListener("dragover", onOver);
    document.removeEventListener("dragend", stop);
    document.removeEventListener("drop", stop);
  };
}
