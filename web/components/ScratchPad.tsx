import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useStored } from "../hooks";
import { useFloating } from "../floating";

/** A small shared notepad next to the dock. Kept on the hub, so it is the same on every device. Saves as you type. */
export function ScratchPad() {
  const [ui, setUi] = useStored("scratch", { open: false });
  const [text, setText] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "error">("idle");
  const typing = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(text);
  latest.current = text;
  const float = useFloating("scratch");

  // Load when opened, and again when the window comes back (another device may have changed it).
  const load = useCallback(() => {
    if (typing.current) return;
    api
      .scratch()
      .then((r) => !typing.current && setText(r.text))
      .catch(() => {});
  }, []);
  useEffect(() => {
    load();
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  const save = useCallback((value: string) => {
    clearTimeout(timer.current);
    if (!typing.current) return;
    setState("saving");
    api
      .setScratch(value)
      .then(() => {
        if (latest.current === value) typing.current = false;
        setState("idle");
      })
      .catch(() => setState("error"));
  }, []);
  useEffect(() => () => save(latest.current), [save]);

  if (!ui.open)
    return (
      <button
        type="button"
        ref={float.ref}
        className={`dock scratch-chip ${float.floating ? "floating" : ""}`}
        style={{ ...float.style, width: undefined, height: undefined, flexBasis: undefined }}
        {...float.headProps}
        onClick={() => setUi({ open: true })} title={text ? text.slice(0, 200) : "메모"}>
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 4h14v11l-5 5H5zM14 20v-5h5M9 9h6M9 13h3" />
        </svg>
        메모
      </button>
    );
  return (
    <aside ref={float.ref} className={`dock scratch ${float.floating ? "floating" : ""}`} style={float.style} aria-label="메모">
      <div className="dock-head scratch-head" {...float.headProps}>
        <span>메모</span>
        <span className={`small ${state === "error" ? "error" : "muted"}`}>{state === "saving" ? "저장 중…" : state === "error" ? "저장 안 됨" : ""}</span>
        <button type="button" className="dock-caret scratch-close" onClick={() => (save(text), setUi({ open: false }))} aria-label="메모 접기" title="접기">
          ▾
        </button>
      </div>
      <textarea
        value={text}
        maxLength={20000}
        placeholder="아무거나 적어 두세요"
        spellCheck={false}
        onChange={(e) => {
          typing.current = true;
          const value = e.target.value;
          setText(value);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => save(value), 700);
        }}
        onBlur={() => save(text)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            save(text);
            setUi({ open: false });
          }
        }}
      />
      {float.grip}
    </aside>
  );
}
