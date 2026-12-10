import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {  useMenu } from "../../a11y";
import { usePrefs } from "../../hooks";
import type { SendBehavior } from "../../api";
import { SnippetPicker } from "../../automation";
import { useDictation } from "../../speech";
import { originalOf, prepareImage, type Prepared } from "../../images";

export const SEND_MODES: Array<{ id: SendBehavior; label: string; detail: string }> = [
  { id: "queue", label: "끝나면 보내기", detail: "지금 작업이 끝난 뒤 이어서 전달" },
  { id: "steer", label: "지금 끼어들기", detail: "작업을 멈추지 않고 바로 반영" },
  { id: "interrupt", label: "멈추고 보내기", detail: "지금 작업을 멈추고 이 메시지로 새로 시작" },
];

/**
 * Shown above the input only while the agent works: how the next message is delivered. An agent
 * that cannot take a message into a running turn (Kiro and other ACP providers) would stop the
 * turn on 지금 끼어들기, so that choice is offered as unavailable.
 */
export function SendModeLine({ value, onChange, canSteer = true }: { value: SendBehavior; onChange: (v: SendBehavior) => void; canSteer?: boolean }) {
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
  const [images, setImages] = useState<Prepared[]>([]);
  // Send the pictures as picked instead of the smaller versions (only offered when some were made smaller).
  const [original, setOriginal] = useState(false);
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
  const addFiles = (files: Iterable<File>) => {
    for (const file of files) {
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) continue;
      if (file.size > 40 * 1024 * 1024) {
        setError("이미지는 40MB까지");
        continue;
      }
      void prepareImage(file)
        .then((img) => setImages((list) => (list.length >= 6 ? list : [...list, img])))
        .catch((e) => setError((e as Error).message));
    }
  };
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

  const send = async () => {
    if (dictation.listening) dictation.stop();
    const value = text.trim();
    if (!value && !images.length) return;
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
      );
      setText("");
      setImages([]);
      setOriginal(false);
      sessionStorage.removeItem(draftKey);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="composer"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return;
        e.preventDefault();
        addFiles(e.dataTransfer.files);
      }}
    >
      {running ? <SendModeLine value={behavior} onChange={setBehavior} canSteer={canSteer} /> : null}
      {images.length ? (
        <div className="composer-images">
          {images.map((img, i) => (
            <span key={i} className="composer-thumb">
              <img src={img.url} alt="" />
              <button type="button" aria-label="빼기" onClick={() => setImages((list) => list.filter((_, j) => j !== i))}>
                ×
              </button>
            </span>
          ))}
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
        onInput={(e) => {
          // Grow with the text on phones, up to about six lines.
          const t = e.currentTarget;
          if (!matchMedia("(pointer: coarse)").matches) return;
          t.style.height = "auto";
          t.style.height = `${Math.min(t.scrollHeight, 160)}px`;
        }}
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
        <label className="pane-icon composer-attach" title="이미지" aria-label="이미지">
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden onChange={(e) => (addFiles(e.target.files ?? []), (e.target.value = ""))} />
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2.5" />
            <circle cx="9" cy="10" r="1.8" />
            <path d="m4 18 5-5 4 4 3-3 4 4" />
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
        <button className="button primary" disabled={busy || (!text.trim() && !images.length)} onClick={() => void send()}>
          {busy ? "보내는 중…" : "보내기"}
        </button>
      </div>
    </div>
  );
}
