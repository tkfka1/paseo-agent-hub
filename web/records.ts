import { useCallback, useEffect, useState } from "react";
import { request } from "./api";
import { live } from "./live";

export interface Note { id: string; title: string; body: string; pinned: boolean; createdAt: string; updatedAt: string }
export type IdeaStatus = "open" | "active" | "done" | "archived";
export interface Idea {
  id: string;
  title: string;
  body: string;
  category: string;
  status: IdeaStatus;
  comments: Array<{ id: string; body: string; createdAt: string }>;
  createdAt: string;
  updatedAt: string;
}
export interface WikiDoc { id: string; slug: string; title: string; tag: string; content: string; createdAt: string; updatedAt: string }
export interface WikiVersion { at: string; title: string; tag: string; content: string }
type Kinds = { notes: Note; ideas: Idea; wiki: WikiDoc };
export type RecordKind = keyof Kinds;

export const IDEA_STATUS: Record<IdeaStatus, { label: string; badge: string }> = {
  open: { label: "정리 중", badge: "" },
  active: { label: "진행 중", badge: "hk-badge--accent" },
  done: { label: "완료", badge: "hk-badge--success" },
  archived: { label: "보관", badge: "" },
};

const enc = encodeURIComponent;
export const recordsApi = {
  list: <K extends RecordKind>(kind: K) => request<{ items: Array<Kinds[K]> }>("GET", `/api/records/${kind}`),
  addNote: (body: Partial<Pick<Note, "title" | "body" | "pinned">>) => request<Note>("POST", "/api/records/notes", body),
  updateNote: (id: string, body: Partial<Pick<Note, "title" | "body" | "pinned">>) => request<Note>("PATCH", `/api/records/notes/${enc(id)}`, body),
  addIdea: (body: Partial<Pick<Idea, "title" | "body" | "category" | "status">>) => request<Idea>("POST", "/api/records/ideas", body),
  updateIdea: (id: string, body: Partial<Pick<Idea, "title" | "body" | "category" | "status">>) => request<Idea>("PATCH", `/api/records/ideas/${enc(id)}`, body),
  addComment: (id: string, body: string) => request<Idea>("POST", `/api/records/ideas/${enc(id)}/comments`, { body }),
  removeComment: (id: string, commentId: string) => request<Idea>("DELETE", `/api/records/ideas/${enc(id)}/comments/${enc(commentId)}`),
  addWiki: (body: Partial<Pick<WikiDoc, "title" | "tag" | "content">>) => request<WikiDoc>("POST", "/api/records/wiki", body),
  updateWiki: (id: string, body: Partial<Pick<WikiDoc, "title" | "tag" | "content">>) => request<WikiDoc>("PATCH", `/api/records/wiki/${enc(id)}`, body),
  wikiHistory: (id: string) => request<{ versions: WikiVersion[] }>("GET", `/api/records/wiki/${enc(id)}/history`),
  restoreWiki: (id: string, at: string) => request<WikiDoc>("POST", `/api/records/wiki/${enc(id)}/restore`, { at }),
  remove: (kind: RecordKind, id: string) => request<void>("DELETE", `/api/records/${kind}/${enc(id)}`),
  import: (data: { notes?: unknown[]; ideas?: unknown[]; wiki?: unknown[] }) => request<{ added: Record<RecordKind, number> }>("POST", "/api/records/import", data),
};

/** One kind's items, kept fresh when this or another browser changes them. `upsert` applies a save locally right away. */
export function useRecords<K extends RecordKind>(kind: K) {
  const [items, setItems] = useState<Array<Kinds[K]> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    recordsApi
      .list(kind)
      .then((r) => (setItems(r.items), setError(null)))
      .catch((e) => setError((e as Error).message));
  }, [kind]);
  useEffect(() => {
    reload();
    const on = (k: string) => k === kind && reload();
    live.recordListeners.add(on);
    return () => void live.recordListeners.delete(on);
  }, [kind, reload]);
  const upsert = useCallback((item: Kinds[K]) => setItems((list) => (list ? (list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [item, ...list]) : [item])), []);
  const drop = useCallback((id: string) => setItems((list) => list?.filter((x) => x.id !== id) ?? null), []);
  return { items, error, reload, upsert, drop };
}

/** First lines of a body as plain text, for list rows. */
export function excerpt(text: string, n = 90): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~[\]()|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > n ? `${plain.slice(0, n)}…` : plain;
}

/** Matches all words of `q` (case-insensitive) anywhere in the given fields. */
export function matchesQuery(q: string, ...fields: Array<string | undefined>): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fields.join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
}
