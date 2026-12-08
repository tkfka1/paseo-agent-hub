import { useEffect, useRef, useState } from "react";

/**
 * 말하기 and 읽어주기 with the browser's own Web Speech API (no hub or LLM API involved).
 * Speech recognition exists in Chrome, Edge and Safari; Chrome and Edge send the audio to their
 * speech service. Reading aloud (speechSynthesis) works everywhere with the system voices.
 */

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
};

const RecognitionCtor = (): (new () => Recognition) | null =>
  typeof window === "undefined" ? null : ((window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition ?? null);

export const canListen = () => !!RecognitionCtor();
export const canSpeak = () => typeof window !== "undefined" && "speechSynthesis" in window;

const ERRORS: Record<string, string> = {
  "not-allowed": "마이크 권한이 없습니다. 브라우저 주소창의 사이트 설정에서 허용해 주세요.",
  "service-not-allowed": "이 브라우저에서 음성 인식을 쓸 수 없습니다.",
  "audio-capture": "마이크를 찾지 못했습니다.",
  network: "음성 인식 서버에 연결하지 못했습니다.",
  "no-speech": "",
  aborted: "",
};

/**
 * Dictation into a text box. `onText(final, interim)`: `final` is text to keep, `interim` the
 * words still being recognised (shown, replaced as they settle).
 */
export function useDictation(lang: string, onText: (final: string, interim: string) => void) {
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const cb = useRef(onText);
  cb.current = onText;
  useEffect(() => () => rec.current?.abort(), []);
  const start = async () => {
    const Ctor = RecognitionCtor();
    if (!Ctor) return setError("이 브라우저는 음성 입력을 지원하지 않습니다 (Chrome, Edge, Safari에서 됩니다).");
    const blocked = await microphoneBlocked();
    if (blocked) return setError(blocked);
    rec.current?.abort();
    const r = new Ctor();
    r.lang = lang;
    r.continuous = true;
    r.interimResults = true;
    r.onresult = (e) => {
      let final = "";
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += t;
        else interim += t;
      }
      cb.current(final, interim);
    };
    r.onerror = (e) => {
      const msg = ERRORS[e.error] ?? `음성 인식 오류: ${e.error}`;
      if (msg) setError(msg);
    };
    r.onend = () => {
      setListening(false);
      cb.current("", "");
    };
    rec.current = r;
    setError(null);
    try {
      r.start();
      setListening(true);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const stop = () => rec.current?.stop();
  return { listening, error, start, stop, toggle: () => (listening ? stop() : void start()), supported: canListen() };
}

/**
 * Asks for the microphone first: speech recognition alone does not always show the browser's
 * permission prompt (and then fails silently). Returns why it cannot be used, or null.
 */
async function microphoneBlocked(): Promise<string | null> {
  if (!window.isSecureContext) return "마이크는 https 주소에서만 쓸 수 있습니다.";
  const policy = (document as any).permissionsPolicy ?? (document as any).featurePolicy;
  if (policy?.allowsFeature && !policy.allowsFeature("microphone")) return "이 페이지가 마이크를 막고 있습니다. 새로고침(캐시 비우고)한 뒤 다시 눌러 보세요.";
  if (!navigator.mediaDevices?.getUserMedia) return null;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    return null;
  } catch (e) {
    const name = (e as DOMException).name;
    if (name === "NotAllowedError" || name === "SecurityError")
      return "마이크가 막혀 있습니다. 주소창 왼쪽 자물쇠(사이트 설정) → 마이크 → 허용으로 바꾼 뒤 새로고침하세요.";
    if (name === "NotFoundError") return "마이크를 찾지 못했습니다.";
    if (name === "NotReadableError") return "다른 프로그램이 마이크를 쓰고 있습니다.";
    return `마이크를 열지 못했습니다 (${name}).`;
  }
}

/** Text worth hearing: no code, no link targets, no Markdown marks. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " (코드는 생략) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "(링크)")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\|.*\|\s*$/gm, "")
    .replace(/[*_~>]+/g, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

let speakingId: string | null = null;
const speakListeners = new Set<(id: string | null) => void>();
const setSpeaking = (id: string | null) => {
  speakingId = id;
  speakListeners.forEach((l) => l(id));
};

/** Reads `text` aloud (stopping whatever was being read). `id` lets buttons show which one plays. */
export function speak(text: string, opts: { lang: string; rate: number; id?: string }): void {
  if (!canSpeak()) return;
  const synth = window.speechSynthesis;
  synth.cancel();
  const clean = speakable(text);
  if (!clean) return;
  // Long replies are read in parts; some browsers stop a single utterance after ~15 seconds.
  const parts = clean.match(/[^.!?。\n]+[.!?。]?\s*|\n/g)?.reduce<string[]>((acc, s) => {
    const last = acc[acc.length - 1];
    if (last && last.length + s.length < 220) acc[acc.length - 1] = last + s;
    else if (s.trim()) acc.push(s);
    return acc;
  }, []) ?? [clean];
  const voice = synth.getVoices().find((v) => v.lang.replace("_", "-").toLowerCase().startsWith(opts.lang.toLowerCase().slice(0, 2)));
  const id = opts.id ?? "x";
  setSpeaking(id);
  parts.forEach((p, i) => {
    const u = new SpeechSynthesisUtterance(p);
    u.lang = opts.lang;
    u.rate = opts.rate;
    if (voice) u.voice = voice;
    if (i === parts.length - 1) u.onend = () => speakingId === id && setSpeaking(null);
    u.onerror = () => speakingId === id && setSpeaking(null);
    synth.speak(u);
  });
}

export function stopSpeaking(): void {
  if (canSpeak()) window.speechSynthesis.cancel();
  setSpeaking(null);
}

/** Which reply is being read now (null when nothing is). */
export function useSpeaking(): string | null {
  const [id, setId] = useState(speakingId);
  useEffect(() => {
    speakListeners.add(setId);
    return () => void speakListeners.delete(setId);
  }, []);
  return id;
}
