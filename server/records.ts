/**
 * 메모장 · 아이디어 · 위키: personal records kept on the hub (one storage document per kind).
 * Shapes follow mynote's, so its data can be imported as is.
 */
import { randomUUID } from "node:crypto";
import { RestoreGate } from "./restoreGate.js";
import { commitStorageWrite, type Storage } from "./storage.js";

export interface Note {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
}
export type IdeaStatus = "open" | "active" | "done" | "archived";
interface IdeaComment {
  id: string;
  body: string;
  createdAt: string;
}
export interface Idea {
  id: string;
  title: string;
  body: string;
  category: string;
  status: IdeaStatus;
  comments: IdeaComment[];
  createdAt: string;
  updatedAt: string;
}
export interface WikiDoc {
  id: string;
  slug: string;
  title: string;
  tag: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}
/** A wiki document as it was before an editing session. */
export interface WikiVersion {
  at: string;
  title: string;
  tag: string;
  content: string;
}
export type RecordKind = "notes" | "ideas" | "wiki";
type Doc = { notes: Note[]; ideas: Idea[]; wiki: WikiDoc[] };

const LIMIT = 2000;
const RECORD_KEYS: Record<RecordKind, string> = { notes: "records-notes", ideas: "records-ideas", wiki: "records-wiki" };
const WIKI_HISTORY_KEY = "records-wiki-history";
const STATUSES: IdeaStatus[] = ["open", "active", "done", "archived"];
/** Versions kept per document, and the pause after which the next save starts a new version. */
const VERSIONS = 30;
const SESSION_GAP_MS = 10 * 60_000;

const now = () => new Date().toISOString();
const id = () => randomUUID();
const str = (v: unknown, max: number) => (typeof v === "string" ? v : v == null ? "" : String(v)).replace(/\r\n/g, "\n").slice(0, max);

/** Accepts mynote's words too (정리중, doing, …). */
export function ideaStatus(v: unknown): IdeaStatus {
  const t = String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (STATUSES.includes(t as IdeaStatus)) return t as IdeaStatus;
  if (["doing", "progress", "in_progress", "진행", "진행중"].includes(t)) return "active";
  if (["complete", "completed", "finished", "완료"].includes(t)) return "done";
  if (["archive", "보관"].includes(t)) return "archived";
  return "open";
}

/** URL part for a wiki title: letters (any script), digits and dashes. */
export function slugify(title: string): string {
  const s = title
    .trim()
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return s || "wiki";
}

/** A note's title, or its first line when it has none. */
export function noteTitle(title: string, body: string): string {
  return title.trim() || body.trim().split("\n")[0].replace(/^#+\s*/, "").slice(0, 80) || "새 메모";
}

export class RecordStore {
  private doc: Doc = { notes: [], ideas: [], wiki: [] };
  private history: Record<string, WikiVersion[]> = {};
  /** Set only if a history write failed and rolling back the document write also failed. */
  private historyDirty = false;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly storage: Storage,
    private readonly changed: (kind: RecordKind) => void = () => {},
    private readonly gate: RestoreGate = new RestoreGate(),
    private readonly warn?: (msg: string, extra?: object) => void,
  ) {}

  async load(): Promise<void> {
    for (const kind of Object.keys(RECORD_KEYS) as RecordKind[]) (this.doc as Any)[kind] = (await this.storage.get<unknown[]>(RECORD_KEYS[kind])) ?? [];
    this.history = (await this.storage.get<Record<string, WikiVersion[]>>(WIKI_HISTORY_KEY)) ?? {};
    this.historyDirty = false;
  }

  /** Re-reads restored records and tells browsers all three kinds changed (used after a restore). */
  async reload(): Promise<void> {
    await this.chain;
    await this.load();
    for (const kind of Object.keys(RECORD_KEYS) as RecordKind[]) this.changed(kind);
  }

  /** Writes run one at a time, in order; the gate drains them before a restore imports data. */
  private writeLocked<T>(kind: RecordKind, fn: () => T): Promise<T> {
    const run = this.chain.then(async () => {
      const beforeKind = structuredClone(this.doc[kind]);
      const beforeHistory = kind === "wiki" ? structuredClone(this.history) : null;
      const restoreMemory = () => {
        (this.doc as Any)[kind] = beforeKind as Any;
        if (beforeHistory) this.history = beforeHistory;
      };
      const warnRollback = (error: unknown) => {
        const extra = { error: error instanceof Error ? error.message : String(error) };
        if (this.warn) this.warn("records wiki rollback write failed", extra);
        else console.warn("records wiki rollback write failed", extra);
      };
      let out: T;
      try {
        out = fn();
      } catch (error) {
        restoreMemory();
        throw error;
      }
      try {
        await commitStorageWrite(`records ${kind} write`, () => this.storage.set(RECORD_KEYS[kind], this.doc[kind]), this.warn);
      } catch (error) {
        restoreMemory();
        throw error;
      }
      const historyChanged = kind === "wiki" && JSON.stringify(this.history) !== JSON.stringify(beforeHistory);
      if (kind === "wiki" && (historyChanged || this.historyDirty)) {
        try {
          await commitStorageWrite("records wiki history write", () => this.storage.set(WIKI_HISTORY_KEY, this.history), this.warn);
          this.historyDirty = false;
        } catch (error) {
          // The document write already persisted; put it back so doc and history stay one revision.
          let rolledBack = false;
          try {
            await commitStorageWrite("records wiki rollback write", () => this.storage.set(RECORD_KEYS.wiki, beforeKind), this.warn);
            rolledBack = true;
          } catch (rollbackError) {
            warnRollback(rollbackError);
          }
          if (rolledBack) {
            restoreMemory();
          } else {
            // Storage still has the new document; keep memory aligned with it and retry history next write.
            this.historyDirty = true;
          }
          throw error;
        }
      }
      this.changed(kind);
      return out;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    return this.gate.run(fn);
  }

  list<K extends RecordKind>(kind: K): Doc[K] {
    return this.doc[kind];
  }

  private find<K extends RecordKind>(kind: K, itemId: string): Doc[K][number] {
    const item = (this.doc[kind] as Array<{ id: string }>).find((x) => x.id === itemId);
    if (!item) throw Object.assign(new Error("찾을 수 없습니다."), { statusCode: 404 });
    return item as Doc[K][number];
  }

  private room(kind: RecordKind): void {
    if (this.doc[kind].length >= LIMIT) throw Object.assign(new Error(`최대 ${LIMIT}개까지 저장할 수 있습니다.`), { statusCode: 400 });
  }

  // ---- notes
  addNote(input: { title?: string; body?: string; pinned?: boolean }): Promise<Note> {
    return this.mutate(async () => {
      this.room("notes");
      const t = now();
      const body = str(input.body, 200_000);
      const note: Note = { id: id(), title: noteTitle(str(input.title, 200), body), body, pinned: Boolean(input.pinned), createdAt: t, updatedAt: t };
      return this.writeLocked("notes", () => (this.doc.notes.unshift(note), note));
    });
  }
  updateNote(itemId: string, patch: { title?: string; body?: string; pinned?: boolean }): Promise<Note> {
    return this.mutate(async () => {
      const note = this.find("notes", itemId);
      return this.writeLocked("notes", () => {
        if (patch.body !== undefined) note.body = str(patch.body, 200_000);
        if (patch.title !== undefined || patch.body !== undefined) note.title = noteTitle(patch.title !== undefined ? str(patch.title, 200) : note.title, note.body);
        if (patch.pinned !== undefined) note.pinned = patch.pinned;
        note.updatedAt = now();
        return note;
      });
    });
  }

  // ---- ideas
  addIdea(input: { title?: string; body?: string; category?: string; status?: string }): Promise<Idea> {
    return this.mutate(async () => {
      this.room("ideas");
      const t = now();
      const idea: Idea = {
        id: id(),
        title: str(input.title, 200).trim() || "아이디어",
        body: str(input.body, 100_000),
        category: str(input.category, 40).trim() || "미분류",
        status: ideaStatus(input.status),
        comments: [],
        createdAt: t,
        updatedAt: t,
      };
      return this.writeLocked("ideas", () => (this.doc.ideas.unshift(idea), idea));
    });
  }
  updateIdea(itemId: string, patch: { title?: string; body?: string; category?: string; status?: string }): Promise<Idea> {
    return this.mutate(async () => {
      const idea = this.find("ideas", itemId);
      return this.writeLocked("ideas", () => {
        if (patch.title !== undefined) idea.title = str(patch.title, 200).trim() || idea.title;
        if (patch.body !== undefined) idea.body = str(patch.body, 100_000);
        if (patch.category !== undefined) idea.category = str(patch.category, 40).trim() || "미분류";
        if (patch.status !== undefined) idea.status = ideaStatus(patch.status);
        idea.updatedAt = now();
        return idea;
      });
    });
  }
  addComment(itemId: string, body: string): Promise<Idea> {
    return this.mutate(async () => {
      const idea = this.find("ideas", itemId);
      const text = str(body, 10_000).trim();
      if (!text) throw Object.assign(new Error("내용을 입력하세요."), { statusCode: 400 });
      return this.writeLocked("ideas", () => {
        idea.comments.push({ id: id(), body: text, createdAt: now() });
        idea.updatedAt = now();
        return idea;
      });
    });
  }
  removeComment(itemId: string, commentId: string): Promise<Idea> {
    return this.mutate(async () => {
      const idea = this.find("ideas", itemId);
      return this.writeLocked("ideas", () => {
        idea.comments = idea.comments.filter((c) => c.id !== commentId);
        return idea;
      });
    });
  }

  // ---- wiki
  private uniqueSlug(title: string, except?: string): string {
    const base = slugify(title);
    let slug = base;
    for (let n = 2; this.doc.wiki.some((d) => d.slug === slug && d.id !== except); n++) slug = `${base}-${n}`;
    return slug;
  }
  addWiki(input: { title?: string; tag?: string; content?: string }): Promise<WikiDoc> {
    return this.mutate(async () => {
      this.room("wiki");
      const title = str(input.title, 200).trim();
      if (!title) throw Object.assign(new Error("제목을 입력하세요."), { statusCode: 400 });
      const t = now();
      const doc: WikiDoc = { id: id(), slug: this.uniqueSlug(title), title, tag: str(input.tag, 40).trim(), content: str(input.content, 500_000), createdAt: t, updatedAt: t };
      return this.writeLocked("wiki", () => (this.doc.wiki.unshift(doc), doc));
    });
  }
  /** Saved versions of a document, newest first. */
  wikiHistory(itemId: string): WikiVersion[] {
    this.find("wiki", itemId);
    return this.history[itemId] ?? [];
  }
  /** Keeps the document's current text as a version (unless it is the newest one already). */
  private snapshot(doc: WikiDoc): void {
    const list = this.history[doc.id] ?? [];
    const top = list[0];
    if (top && top.title === doc.title && top.tag === doc.tag && top.content === doc.content) return;
    this.history[doc.id] = [{ at: doc.updatedAt, title: doc.title, tag: doc.tag, content: doc.content }, ...list].slice(0, VERSIONS);
  }
  /** Puts an earlier version back; the text it replaces is kept as a version too. */
  restoreWiki(itemId: string, at: string): Promise<WikiDoc> {
    return this.mutate(async () => {
      const doc = this.find("wiki", itemId);
      const version = (this.history[itemId] ?? []).find((v) => v.at === at);
      if (!version) throw Object.assign(new Error("그 버전을 찾을 수 없습니다."), { statusCode: 404 });
      return this.writeLocked("wiki", () => {
        this.snapshot(doc);
        if (version.title !== doc.title) doc.slug = this.uniqueSlug(version.title, doc.id);
        Object.assign(doc, { title: version.title, tag: version.tag, content: version.content, updatedAt: now() });
        return doc;
      });
    });
  }
  updateWiki(itemId: string, patch: { title?: string; tag?: string; content?: string }): Promise<WikiDoc> {
    return this.mutate(async () => {
      const doc = this.find("wiki", itemId);
      return this.writeLocked("wiki", () => {
        const changes =
          (patch.title !== undefined && str(patch.title, 200).trim() !== doc.title) ||
          (patch.tag !== undefined && str(patch.tag, 40).trim() !== doc.tag) ||
          (patch.content !== undefined && str(patch.content, 500_000) !== doc.content);
        // Autosave sends many small saves; keep one version per editing session.
        if (changes && Date.now() - Date.parse(doc.updatedAt) > SESSION_GAP_MS) this.snapshot(doc);
        const title = patch.title !== undefined ? str(patch.title, 200).trim() : doc.title;
        if (title && title !== doc.title) {
          doc.title = title;
          doc.slug = this.uniqueSlug(title, doc.id);
        }
        if (patch.tag !== undefined) doc.tag = str(patch.tag, 40).trim();
        if (patch.content !== undefined) doc.content = str(patch.content, 500_000);
        doc.updatedAt = now();
        return doc;
      });
    });
  }

  remove(kind: RecordKind, itemId: string): Promise<void> {
    return this.mutate(async () => {
      this.find(kind, itemId);
      return this.writeLocked(kind, () => {
        (this.doc as Any)[kind] = (this.doc[kind] as Array<{ id: string }>).filter((x) => x.id !== itemId);
        if (kind === "wiki") delete this.history[itemId];
      });
    });
  }

  /**
   * Adds records exported from mynote (or this hub). Items whose id is already here are skipped,
   * so importing twice does not duplicate anything.
   */
  import(input: { notes?: unknown[]; ideas?: unknown[]; wiki?: unknown[] }): Promise<Record<RecordKind, number>> {
    return this.mutate(async () => {
      const added: Record<RecordKind, number> = { notes: 0, ideas: 0, wiki: 0 };
      const time = (v: unknown) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : now());
      const pick = (o: Any, ...keys: string[]) => keys.map((k) => o[k]).find((v) => v !== undefined);
      if (input.notes?.length)
        await this.writeLocked("notes", () => {
          const have = new Set(this.doc.notes.map((n) => n.id));
          for (const raw of input.notes as Any[]) {
            const nid = String(raw?.id ?? id());
            if (have.has(nid) || this.doc.notes.length >= LIMIT) continue;
            const body = str(raw.body, 200_000);
            this.doc.notes.push({ id: nid, title: noteTitle(str(raw.title, 200), body), body, pinned: Boolean(raw.pinned), createdAt: time(pick(raw, "createdAt", "created_at")), updatedAt: time(pick(raw, "updatedAt", "updated_at")) });
            added.notes++;
          }
        });
      if (input.ideas?.length)
        await this.writeLocked("ideas", () => {
          const have = new Set(this.doc.ideas.map((n) => n.id));
          for (const raw of input.ideas as Any[]) {
            const iid = String(raw?.id ?? id());
            if (have.has(iid) || this.doc.ideas.length >= LIMIT) continue;
            this.doc.ideas.push({
              id: iid,
              title: str(raw.title, 200).trim() || "아이디어",
              body: str(raw.body, 100_000),
              category: str(raw.category, 40).trim() || "미분류",
              status: ideaStatus(raw.status),
              comments: (Array.isArray(raw.comments) ? raw.comments : [])
                .filter((c: Any) => c && c.body)
                .map((c: Any) => ({ id: String(c.id ?? id()), body: str(c.body, 10_000), createdAt: time(pick(c, "createdAt", "created_at")) })),
              createdAt: time(pick(raw, "createdAt", "created_at")),
              updatedAt: time(pick(raw, "updatedAt", "updated_at")),
            });
            added.ideas++;
          }
        });
      if (input.wiki?.length)
        await this.writeLocked("wiki", () => {
          const have = new Set(this.doc.wiki.map((n) => n.id));
          for (const raw of input.wiki as Any[]) {
            const wid = String(raw?.id ?? id());
            const title = str(raw.title, 200).trim();
            if (have.has(wid) || !title || this.doc.wiki.length >= LIMIT) continue;
            const slug = raw.slug && !this.doc.wiki.some((d) => d.slug === raw.slug) ? String(raw.slug).slice(0, 90) : this.uniqueSlug(title);
            this.doc.wiki.push({ id: wid, slug, title, tag: str(raw.tag, 40).trim(), content: str(pick(raw, "content", "body"), 500_000), createdAt: time(pick(raw, "createdAt", "created_at")), updatedAt: time(pick(raw, "updatedAt", "updated_at")) });
            added.wiki++;
          }
        });
      return added;
    });
  }
}

type Any = Record<string, any>;
