import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {  useMenu } from "../../a11y";
import { usePrefs } from "../../hooks";
import type { SendBehavior } from "../../api";
import { SnippetPicker } from "../../automation";
import { useDictation } from "../../speech";
import { originalOf, prepareImage } from "../../images";
import { MAX_PICTURES, isPicture, skippedText, type Dropped } from "../../attach";
import { onComposeRequest, withAdded } from "../../compose";
import { useDraftPictures, useFileUploads } from "../../draftHooks";
import { DropOverlay, FileChips, useFileDrop } from "./attach";
import { setPendingSwitch, usePendingSwitch } from "../../providerSwitch";

const SEND_MODES: Array<{ id: SendBehavior; label: string; detail: string }> = [
  { id: "queue", label: "끝나면 보내기", detail: "지금 작업이 끝난 뒤 이어서 전달" },
  { id: "steer", label: "지금 끼어들기", detail: "작업을 멈추지 않고 바로 반영" },
  { id: "interrupt", label: "멈추고 보내기", detail: "지금 작업을 멈추고 이 메시지로 새로 시작" },
];

/**
 * Shown above the input only while the agent works: how the next message is delivered. An agent
 * that cannot take a message into a running turn (Kiro and other ACP providers) would stop the
 * turn on 지금 끼어들기, so that choice is offered as unavailable.
 */
function SendModeLine({ value, onChange, canSteer = true }: { value: SendBehavior; onChange: (v: SendBehavior) => void; canSteer?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const current = SEND_MODES.find((m) => m.id === value) ?? SEND_MODES[0];
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useMenu(open, () => setOpen(false), { inside: [ref], menu: list, trigger: btn });
  return (
    <div className="send-mode agent-menu" ref={ref}>
      <button ref={btn} type="button" className={`send-mode-btn mode-${value}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="send-mode-dot" aria-hidden="true" />
        작업 중 · <strong>{current.label}</strong> ▾
      </button>
      {open ? (
        <div ref={list} className="agent-menu-list send-mode-list" role="menu" aria-label="작업 중에 보내면">
          <div className="agent-menu-label">작업 중에 보내면</div>
          {SEND_MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemradio"
              aria-checked={m.id === value}
              className={m.id === value ? "active" : ""}
              disabled={m.id === "steer" && !canSteer}
              onClick={() => {
                onChange(m.id);
                setOpen(false);
              }}
            >
              <span className="check">{m.id === value ? "✓" : ""}</span>
              <span className="send-mode-text">
                <strong>{m.label}</strong>
                <span className="muted small">{m.id === "steer" && !canSteer ? "이 에이전트는 작업 중에 끼어들 수 없습니다 (작업이 멈춥니다)" : m.detail}</span>
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

const warmed = new Map<string, number>();
/** Asks the hub to load the agent on its host while the user types (at most every 5 minutes per agent). */
function warmAgent(hostId: string, agentId: string): void {
  const key = `${hostId}:${agentId}`;
  if (Date.now() - (warmed.get(key) ?? 0) < 300_000) return;
  warmed.set(key, Date.now());
  void api.warm(hostId, agentId).catch(() => warmed.delete(key));
}

export function Composer({ hostId, agentId, running, agentQueued, canSteer = true }: { hostId: string; agentId: string; running: boolean; agentQueued?: number; canSteer?: boolean }) {
  const [text, setText] = useState("");
  // Pictures and files attached to this chat's message live on the page, not in this box: they stay
  // when you go to another chat and come back (see drafts.ts).
  const { images, original, setImages, setOriginal, clear: clearPictures } = useDraftPictures(hostId, agentId);
  // `original`: send the pictures as picked instead of the smaller versions (only offered when some were made smaller).
  useEffect(() => {
    if (original && !images.some((i) => i.shrunk)) setOriginal(false);
  }, [original, images]);
  const [prefs] = usePrefs();
  // The default from 설정; 지금 끼어들기 falls back to 끝나면 보내기 where it would stop the turn instead.
  const preferred = (): SendBehavior => (prefs.sendWhileRunning === "steer" && !canSteer ? "queue" : prefs.sendWhileRunning);
  const [behavior, setBehavior] = useState<SendBehavior>(preferred);
  useEffect(() => setBehavior(preferred()), [prefs.sendWhileRunning, running, canSteer]);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  // A send that takes long is almost always the host loading an agent that had been idle.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return setSlow(false);
    const t = setTimeout(() => setSlow(true), 2000);
    return () => clearTimeout(t);
  }, [busy]);
  const [error, setError] = useState<string | null>(null);
  const uploads = useFileUploads(hostId, agentId);
  // Dragged, pasted or picked: pictures are sent as pictures, any other file is uploaded to the host.
  const addFiles = (files: Iterable<File>, folders: string[] = []) => {
    const other: File[] = [];
    for (const file of files) {
      if (!isPicture(file)) {
        other.push(file);
        continue;
      }
      if (file.size > 40 * 1024 * 1024) {
        setError("이미지는 40MB까지");
        continue;
      }
      void prepareImage(file)
        .then((img) => setImages((list) => (list.length >= MAX_PICTURES ? list : [...list, img])))
        .catch((e) => setError((e as Error).message));
    }
    const skipped = other.length ? uploads.add(other) : { tooBig: [], extra: 0 };
    const why = skippedText({ folders, ...skipped });
    if (why) setError(why);
  };
  const onDropped = (d: Dropped) => {
    setError(null);
    addFiles(d.files, d.folders);
    box.current?.focus({ preventScroll: true });
  };
  // The whole chat takes a drop, not only this box.
  const [page, setPage] = useState<HTMLElement | null>(null);
  const dragging = useFileDrop(page, onDropped);
  const draftKey = useMemo(() => `agent-hub:draft:${hostId}:${agentId}`, [hostId, agentId]);
  // 말하기: recognised words go into the box (what is still being recognised shows after it).
  const voice = prefs.voice ?? { lang: "ko-KR", rate: 1.05, autoRead: false };
  const [interim, setInterim] = useState("");
  const dictation = useDictation(voice.lang, (final, partial) => {
    if (final)
      setText((t) => {
        const next = `${t}${t && !/\s$/.test(t) ? " " : ""}${final.trim()}`;
        sessionStorage.setItem(draftKey, next);
        return next;
      });
    setInterim(partial);
  });
  useEffect(() => setText(sessionStorage.getItem(draftKey) ?? ""), [draftKey]);
  // A menu elsewhere on the chat (a sent message's 입력칸에 넣기) puts text in here.
  useEffect(
    () =>
      onComposeRequest(hostId, agentId, (added) => {
        const next = withAdded(sessionStorage.getItem(draftKey) ?? "", added);
        sessionStorage.setItem(draftKey, next);
        setText(next);
        requestAnimationFrame(() => {
          const t = box.current;
          if (!t) return;
          t.focus({ preventScroll: true });
          t.setSelectionRange(next.length, next.length);
        });
      }),
    [hostId, agentId, draftKey],
  );
  // Phones: the box grows with its text (typed, dictated, a saved draft, or emptied after sending).
  const box = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    if (box.current && matchMedia("(pointer: coarse)").matches) fitHeight(box.current, 160);
  }, [text, interim]);

  // Picked in the model menu: this message goes to another AI tool, and the chat moves with it.
  const switchTo = usePendingSwitch(hostId, agentId);
  const send = async () => {
    if (dictation.listening) dictation.stop();
    const value = text.trim();
    if (!value && !images.length && !uploads.ids.length) return;
    if (uploads.busy) return setError("파일을 올리는 중입니다. 끝나면 보낼 수 있습니다.");
    if (uploads.failed) return setError("올리지 못한 파일이 있습니다. 빼거나 다시 시도해 주세요.");
    if (switchTo && (running || (agentQueued ?? 0) > 0)) return setError("작업이 끝난 뒤에 AI를 바꿀 수 있습니다. 멈추거나 끝날 때까지 기다려 주세요.");
    setBusy(true);
    setError(null);
    try {
      const wanted = original && images.some((i) => i.shrunk);
      const files = await Promise.all(images.map(async (i) => ((wanted && (await originalOf(i))) || { mimeType: i.mimeType, data: i.data })));
      await api.send(
        hostId,
        agentId,
        value,
        files.map(({ mimeType, data }) => ({ mimeType, data })),
        images.map((i) => i.thumb).filter(Boolean),
        running || (agentQueued ?? 0) > 0 ? behavior : undefined,
        prefs.queueOneByOne,
        uploads.ids,
        switchTo ? { provider: switchTo.provider, ...(switchTo.model ? { model: switchTo.model } : {}) } : undefined,
      );
      if (switchTo) setPendingSwitch(hostId, agentId, null);
      setText("");
      clearPictures();
      uploads.clear();
      sessionStorage.removeItem(draftKey);
    } catch (e) {
      // The hub forgot the uploaded files (it restarted, or it has been many hours): they have to go up again.
      if ((e as { code?: string }).code === "upload_gone") uploads.expire("호스트에 올린 파일이 사라졌습니다. 빼고 다시 올려 주세요.");
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`composer ${dragging ? "drop-target" : ""}`} ref={(el) => setPage(el?.closest<HTMLElement>(".agent-page") ?? null)}>
      {dragging && page ? <DropOverlay page={page} count={dragging.count} /> : null}
      {running && !switchTo ? <SendModeLine value={behavior} onChange={setBehavior} canSteer={canSteer} /> : null}
      {switchTo ? (
        <div className="switch-line small" role="status">
          <span>
            다음 메시지는 <strong>{switchTo.label}</strong>(으)로 보냅니다. 지금까지의 대화가 넘어갑니다.
          </span>
          <button type="button" className="button small" onClick={() => setPendingSwitch(hostId, agentId, null)}>
            취소
          </button>
        </div>
      ) : null}
      {images.length || uploads.items.length ? (
        <div className="composer-images">
          {images.map((img, i) => (
            <span key={i} className="composer-thumb">
              <img src={img.url} alt="" />
              <button type="button" aria-label="빼기" onClick={() => setImages((list) => list.filter((_, j) => j !== i))}>
                ×
              </button>
            </span>
          ))}
          <FileChips uploads={uploads} />
          {images.some((i) => i.shrunk) ? (
            <button
              type="button"
              className={`mode-chip image-original ${original ? "on" : ""}`}
              aria-pressed={original}
              title={original ? "줄이지 않은 원본으로 보냅니다 (느릴 수 있음)" : "빠르게 보내려고 크기를 줄였습니다. 눌러서 원본으로 보내기"}
              onClick={() => setOriginal(!original)}
            >
              {original ? `원본으로 보내기 · ${(images.filter((i) => i.shrunk).reduce((n, i) => n + i.file.size, 0) / 1e6).toFixed(1)}MB` : "크기 줄임 · 원본으로?"}
            </button>
          ) : null}
          {original && images.some((i) => i.shrunk && i.file.size > 10 * 1024 * 1024) ? <span className="muted small">10MB 넘는 사진은 줄여서 보냅니다</span> : null}
        </div>
      ) : null}
      <textarea
        ref={box}
        onFocus={() => warmAgent(hostId, agentId)}
        onPaste={(e) => {
          const files = [...e.clipboardData.items].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f);
          if (files.length) {
            e.preventDefault();
            addFiles(files);
          }
        }}
        value={interim ? `${text}${text && !/\s$/.test(text) ? " " : ""}${interim}` : text}
        placeholder={dictation.listening ? "말씀하세요…" : "메시지"}
        readOnly={!!interim}
        onChange={(e) => {
          setText(e.target.value);
          sessionStorage.setItem(draftKey, e.target.value);
        }}
        onKeyDown={(e) => {
          // On touch keyboards Enter inserts a newline; the send button sends.
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !matchMedia("(pointer: coarse)").matches) {
            e.preventDefault();
            void send();
          }
        }}
        rows={matchMedia("(pointer: coarse)").matches ? 1 : 3}
        enterKeyHint="enter"
      />
      <div className="composer-actions">
        {error ? <span className="error small">{error}</span> : null}
        {slow ? <span className="muted small composer-slow">오래 쉰 에이전트를 호스트가 다시 불러오는 중…</span> : null}
        {dictation.supported ? (
          <button
            type="button"
            className={`pane-icon composer-mic ${dictation.listening ? "on" : ""}`}
            title={dictation.listening ? "말하기 끝내기" : "말로 입력"}
            aria-label={dictation.listening ? "말하기 끝내기" : "말로 입력"}
            aria-pressed={dictation.listening}
            onMouseDown={(e) => e.preventDefault()}
            onClick={dictation.toggle}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" />
              <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
            </svg>
          </button>
        ) : null}
        {dictation.error ? <span className="error small">{dictation.error}</span> : null}
        <SnippetPicker
          onPick={(t) => {
            const next = text.trim() ? `${text}\n${t}` : t;
            setText(next);
            sessionStorage.setItem(draftKey, next);
          }}
        />
        {/* No `accept`: on iPhone this offers 사진 보관함, 사진 찍기 and 파일 선택 together. */}
        <label className="pane-icon composer-attach" title="사진·파일 첨부 (끌어다 놓아도 됩니다)" aria-label="사진·파일 첨부">
          <input type="file" multiple hidden onChange={(e) => (addFiles(e.target.files ?? []), (e.target.value = ""))} />
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m20 11-8.6 8.6a5 5 0 0 1-7.1-7.1l9-9a3.3 3.3 0 0 1 4.7 4.7l-9 9a1.7 1.7 0 0 1-2.4-2.4L15 7" />
          </svg>
        </label>
        {running ? (
          <button
            type="button"
            className="button composer-stop"
            disabled={stopping}
            title="지금 작업 중지"
            aria-label="작업 중지"
            onClick={() => {
              setStopping(true);
              setError(null);
              api
                .stop(hostId, agentId)
                .catch((e) => setError((e as Error).message))
                .finally(() => setStopping(false));
            }}
          >
            <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
            {stopping ? "멈추는 중…" : "중지"}
          </button>
        ) : null}
        <button className="button primary" disabled={busy || uploads.busy || uploads.failed || (!text.trim() && !images.length && !uploads.ids.length)} onClick={() => void send()}>
          {busy ? "보내는 중…" : uploads.busy ? "올리는 중…" : "보내기"}
        </button>
      </div>
    </div>
  );
}

let measurer: HTMLTextAreaElement | null = null;

/**
 * Sets a textarea's height to fit its text. Measures on an off-screen copy, so the box itself never
 * collapses for a moment while typing (that made it, and the 한글 composing underline, jump).
 */
function fitHeight(t: HTMLTextAreaElement, max: number): void {
  if (!measurer) {
    measurer = document.createElement("textarea");
    measurer.setAttribute("aria-hidden", "true");
    measurer.tabIndex = -1;
    Object.assign(measurer.style, { position: "absolute", top: "-9999px", left: "-9999px", visibility: "hidden", height: "0", minHeight: "0", overflow: "hidden" });
    document.body.appendChild(measurer);
  }
  const cs = getComputedStyle(t);
  for (const p of ["font", "letterSpacing", "wordSpacing", "lineHeight", "padding", "border", "boxSizing", "whiteSpace", "wordBreak", "overflowWrap", "tabSize"] as const) measurer.style[p] = cs[p];
  measurer.style.width = `${t.getBoundingClientRect().width}px`;
  measurer.value = t.value || " ";
  const border = cs.boxSizing === "border-box" ? parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth) : 0;
  const want = `${Math.min(Math.max(measurer.scrollHeight + border, parseFloat(cs.minHeight) || 0), max)}px`;
  if (t.style.height !== want) t.style.height = want;
}
