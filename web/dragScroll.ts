/**
 * Scrolls whatever is under the pointer while something is dragged near its top or bottom edge,
 * so a card can be carried to a group that is off screen. Native drag and drop does not do this
 * for inner scroll areas.
 */
const EDGE = 80;
const MAX_STEP = 22;

function scrollableAt(x: number, y: number): HTMLElement | null {
  for (let el = document.elementFromPoint(x, y) as HTMLElement | null; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 1) return el;
  }
  return (document.scrollingElement as HTMLElement | null) ?? null;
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
    const box = scrollableAt(x, y);
    if (box) {
      const rect = box === document.scrollingElement ? { top: 0, bottom: window.innerHeight } : box.getBoundingClientRect();
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, window.innerHeight);
      let step = 0;
      if (y < top + EDGE) step = -Math.ceil(((top + EDGE - y) / EDGE) * MAX_STEP);
      else if (y > bottom - EDGE) step = Math.ceil(((y - (bottom - EDGE)) / EDGE) * MAX_STEP);
      if (step) box.scrollBy(0, step);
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
