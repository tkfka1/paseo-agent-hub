import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * List | detail for 메모장, 아이디어, 위키 (hkaiservice list-detail pattern): the list panel with its
 * search and filters on the left, the selected item on the right. Below 900px only one shows: the
 * list, or the item with a back link.
 */
export function RecordsLayout({ list, detail, hasSelection }: { list: ReactNode; detail: ReactNode; hasSelection: boolean }) {
  return (
    <div className={`rec-page ${hasSelection ? "has-detail" : ""}`}>
      <section className="hk-panel rec-list">{list}</section>
      <section className="hk-panel rec-detail">{detail}</section>
    </div>
  );
}

export function ListHeader({ title, count, action }: { title: string; count?: number; action?: ReactNode }) {
  return (
    <div className="rec-list-head">
      <h1 className="hk-visually-hidden">{title}</h1>
      {count !== undefined ? <span className="muted small">{count}</span> : null}
      <span className="spacer" />
      {action}
    </div>
  );
}

export function SearchBox({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="rec-search">
      <input className="hk-input" type="search" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} aria-label={placeholder} />
    </div>
  );
}

export function Empty({ title, desc, action }: { title: string; desc?: string; action?: ReactNode }) {
  return (
    <div className="hk-empty rec-empty">
      <p className="hk-empty__title">{title}</p>
      {desc ? <p className="hk-empty__desc">{desc}</p> : null}
      {action ? <div className="hk-empty__actions">{action}</div> : null}
    </div>
  );
}

/** "저장 중…" / "저장됨" next to an editor. */
export function SaveState({ state }: { state: "idle" | "saving" | "saved" | "error" }) {
  return <span className={`rec-save small ${state === "error" ? "error" : "muted"}`}>{state === "saving" ? "저장 중…" : state === "saved" ? "저장됨" : state === "error" ? "저장 안 됨" : ""}</span>;
}

/**
 * Saves `value` `delay` ms after it stops changing (and on unmount). `key` identifies the item, so
 * switching items does not save one item's text into another.
 */
export function useAutosave<T>(key: string | null, value: T, save: (v: T) => Promise<unknown>, delay = 700) {
  const [state, setState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const last = useRef<{ key: string | null; json: string }>({ key, json: JSON.stringify(value) });
  const pending = useRef<{ key: string | null; value: T } | null>(null);
  const saveRef = useRef(save);
  saveRef.current = save;
  const flush = () => {
    const p = pending.current;
    if (!p) return;
    pending.current = null;
    setState("saving");
    saveRef
      .current(p.value)
      .then(() => setState("saved"))
      .catch(() => setState("error"));
  };
  useEffect(() => {
    if (last.current.key !== key) {
      last.current = { key, json: JSON.stringify(value) };
      setState("idle");
      return;
    }
    const json = JSON.stringify(value);
    if (json === last.current.json) return;
    last.current.json = json;
    pending.current = { key, value };
    const t = setTimeout(flush, delay);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, value]);
  useEffect(() => () => flush(), [key]);
  return { state, flush };
}

export const ago = (iso: string) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return "방금";
  if (s < 3600) return `${Math.round(s / 60)}분 전`;
  if (s < 86400) return `${Math.round(s / 3600)}시간 전`;
  const d = new Date(iso);
  return s < 86400 * 300 ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
};
