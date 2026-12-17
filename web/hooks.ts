import { useEffect, useState } from "react";
import type { CardSort } from "./order";

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** Local-storage backed state that survives a reload and stays in sync across components and tabs. */
export function useStored<T>(key: string, initial: T): [T, (value: T) => void] {
  const read = (): T => {
    try {
      const raw = localStorage.getItem(`agent-hub:${key}`);
      return raw ? { ...initial, ...JSON.parse(raw) } : initial;
    } catch {
      return initial;
    }
  };
  const [value, setValue] = useState<T>(read);
  useEffect(() => {
    const onChange = (e: Event) => {
      const k = e instanceof StorageEvent ? e.key : (e as CustomEvent<string>).detail;
      if (k === `agent-hub:${key}`) setValue(read());
    };
    window.addEventListener("storage", onChange);
    window.addEventListener("agent-hub:stored", onChange);
    return () => {
      window.removeEventListener("storage", onChange);
      window.removeEventListener("agent-hub:stored", onChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  const set = (next: T) => {
    setValue(next);
    try {
      localStorage.setItem(`agent-hub:${key}`, JSON.stringify(next));
      window.dispatchEvent(new CustomEvent("agent-hub:stored", { detail: `agent-hub:${key}` }));
    } catch {
      /* storage unavailable */
    }
  };
  return [value, set];
}

/** Display preferences for this browser. */
interface Prefs {
  cardsVisible: number;
  showPreview: boolean;
  scale: number;
  /** What sending does while the agent is working. */
  sendWhileRunning: "queue" | "steer" | "interrupt";
  /** "Send when done": one message per turn (hub hands them over one by one) or all together. */
  queueOneByOne: boolean;
  /** The bottom-right widgets side by side, or stacked in one column. */
  widgetLayout: "row" | "column";
  /** Widgets on or off, and where: the agent list's corner, or the chat side (above the message box). */
  widgets: { show: boolean; side?: "list" | "chat" };
  /** 위젯 모양 (computer): separate floating boxes, one box with tabs, or a column beside the list. */
  widgetStyle?: "float" | "tabs" | "rail";
  /** 말하기 / 읽어주기: language, reading speed, read new replies of the open chat aloud. */
  voice: { lang: string; rate: number; autoRead: boolean };
  /** Links inside agent replies: a new browser tab, or this one. */
  linksNewTab: boolean;
  /** Clicking an agent (card, list, search): the pane on the right, or a new browser tab. */
  openAgentIn: "pane" | "tab";
  newAgent: { hostId: string; provider: string; model: string; modeId: string };
  /** 정렬 of the cards inside group and workspace boxes. */
  cardSort?: CardSort;
  /** 카드 크기 in the group and workspace boxes: 작게 (title only), 중간, 크게 (wider boxes, longer preview). */
  cardSize?: CardSize;
}
export type CardSize = "small" | "medium" | "large";
const DEFAULT_PREFS: Prefs = { cardsVisible: 3, showPreview: true, scale: 1, sendWhileRunning: "queue", queueOneByOne: true, widgetLayout: "row", widgets: { show: true, side: "list" }, voice: { lang: "ko-KR", rate: 1.05, autoRead: false }, linksNewTab: true, openAgentIn: "pane", newAgent: { hostId: "", provider: "", model: "", modeId: "" } };
export const usePrefs = () => useStored<Prefs>("prefs", DEFAULT_PREFS);

/** True while a media query matches. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const onChange = () => setMatches(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/** Phone layout: one column, the page is the only thing that scrolls. */
const PHONE_QUERY = "(max-width: 700px)";
export const usePhone = () => useMedia(PHONE_QUERY);

/** A group or workspace box folded to its title row (kept per browser). */
export function useFolded(boxId: string): [boolean, (on: boolean) => void] {
  const [folded, setFolded] = useStored<Record<string, true>>("folded-boxes", {});
  return [
    Boolean(folded[boxId]),
    (on) => {
      const next = { ...folded };
      if (on) next[boxId] = true;
      else delete next[boxId];
      setFolded(next);
    },
  ];
}
