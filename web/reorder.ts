import { useState } from "react";

const TYPE = "application/x-hub-reorder";

/**
 * Drag to reorder a short list (one item per row). Each row gets `rowProps(key)`; dropping on the
 * upper or lower half of a row puts the dragged one before or after it, and `commit` gets the new order.
 * `scope` keeps two lists on one page from taking each other's rows.
 */
export function useReorder(keys: string[], commit: (next: string[]) => void, scope: string) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ key: string; side: "before" | "after" } | null>(null);
  const rowProps = (key: string) => ({
    draggable: true,
    "data-reorder": over?.key === key ? over.side : drag === key ? "dragging" : undefined,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(TYPE, JSON.stringify({ scope, key }));
      e.dataTransfer.effectAllowed = "move";
      setDrag(key);
    },
    onDragEnd: () => {
      setDrag(null);
      setOver(null);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!drag || !e.dataTransfer.types.includes(TYPE)) return;
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      const side = e.clientY < r.top + r.height / 2 ? "before" : "after";
      if (over?.key !== key || over.side !== side) setOver({ key, side });
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver((o) => (o?.key === key ? null : o));
    },
    onDrop: (e: React.DragEvent) => {
      let moved: string | null = null;
      try {
        const d = JSON.parse(e.dataTransfer.getData(TYPE) || "{}");
        if (d.scope === scope) moved = d.key;
      } catch {
        /* not ours */
      }
      setDrag(null);
      setOver(null);
      if (!moved || moved === key) return;
      e.preventDefault();
      const r = e.currentTarget.getBoundingClientRect();
      const after = e.clientY >= r.top + r.height / 2;
      const rest = keys.filter((k) => k !== moved);
      rest.splice(rest.indexOf(key) + (after ? 1 : 0), 0, moved);
      commit(rest);
    },
  });
  return { rowProps, dragging: drag };
}
