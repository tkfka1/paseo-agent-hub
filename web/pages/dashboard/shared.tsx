import { useLayoutEffect, useRef, useState } from "react";
import { useRemembered } from "../../uiMemory";
import { api } from "../../api";
import { placementOf } from "../../boards";
import { DRAG_TYPE } from "../../components/AgentCard";
import { usePhone, usePrefs } from "../../hooks";
import { ResizeHandles, useBoxSize } from "../../boxes";
import { dropIndex } from "../../order";
import { type Agent, type Boards } from "../../types";

function readDrop(e: React.DragEvent): { hostId: string; id: string } | null {
  try {
    return JSON.parse(e.dataTransfer.getData(DRAG_TYPE));
  } catch {
    return null;
  }
}

/** A card was dragged into place: show the order it was dragged into (정렬 → 직접 정한 순서). */
function toManual(): void {
  const key = "agent-hub:prefs";
  try {
    const prefs = JSON.parse(localStorage.getItem(key) ?? "{}");
    if (!prefs.cardSort || prefs.cardSort === "manual") return;
    localStorage.setItem(key, JSON.stringify({ ...prefs, cardSort: "manual" }));
    window.dispatchEvent(new CustomEvent("agent-hub:stored", { detail: key }));
  } catch {
    /* storage unavailable */
  }
}

export type CardProps = { now: number; boards: Boards; showHost: boolean };

export function DropZone({
  groupId,
  className,
  children,
  boxId,
}: {
  groupId: string | null;
  className: string;
  children: React.ReactNode;
  boxId: string;
}) {
  const [over, setOver] = useState(false);
  const [size] = useBoxSize(boxId);
  const box = useRef<HTMLElement>(null);
  return (
    <section
      ref={box}
      className={`${className} ${over ? "drop-over" : ""} resizable`}
      style={size.w > 1 ? { gridColumn: `span ${size.w}` } : undefined}
      data-box={boxId}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        const target = readDrop(e);
        if (!target) return;
        // Anywhere in the box counts: above the first card (header, top gap) puts it first,
        // below the last one puts it last, otherwise between the cards around the pointer.
        const moved = `${target.hostId}:${target.id}`;
        const cardEls = [...e.currentTarget.querySelectorAll<HTMLElement>(".agent-card[data-agent]")];
        const listRect = e.currentTarget.querySelector<HTMLElement>(".card-list")?.getBoundingClientRect() ?? null;
        const { keys, at } = dropIndex(
          cardEls.map((c) => {
            const r = c.getBoundingClientRect();
            return { key: c.dataset.agent!, top: r.top, bottom: r.bottom };
          }),
          moved,
          e.clientY,
          listRect,
        );
        const cards = cardEls;
        void (async () => {
          const inside = cards.some((c) => c.dataset.agent === moved);
          if (!inside) await api.assign({ kind: "agent", ...target }, groupId);
          keys.splice(at, 0, moved);
          await api.setItemOrder(groupId ?? "unmapped", keys);
          toManual();
        })();
      }}
    >
      {children}
      <ResizeHandles id={boxId} box={box} />
    </section>
  );
}

/**
 * A box's cards in one column, tall enough for `visible` cards; the rest scroll inside.
 * On phones nothing scrolls inside a box (only the page does): the first `visible` cards show and
 * "N개 더 보기" shows the rest.
 */
export function CardList({ children, visible: override, fill, memoryKey }: { children: React.ReactNode[]; visible?: number; fill?: boolean; memoryKey?: string }) {
  const [{ cardsVisible }] = usePrefs();
  const visible = override ?? cardsVisible;
  const phone = usePhone();
  if (phone) return <PhoneCardList visible={visible} memoryKey={memoryKey}>{children}</PhoneCardList>;
  return <ScrollCardList visible={visible} fill={fill}>{children}</ScrollCardList>;
}

function PhoneCardList({ children, visible, memoryKey }: { children: React.ReactNode[]; visible: number; memoryKey?: string }) {
  // "N개 더 보기" stays opened when you come back from a chat (the scroll position depends on it).
  const [all, setAll] = useRemembered(memoryKey ? `more:${memoryKey}` : null, false);
  const shown = all ? children : children.slice(0, visible);
  const rest = children.length - shown.length;
  return (
    <>
      <div className="card-grid card-list phone-list">{shown}</div>
      {rest > 0 || all ? (
        <button type="button" className="more-cards" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? "접기" : `${rest}개 더 보기`}
        </button>
      ) : null}
    </>
  );
}

function ScrollCardList({ children, visible, fill }: { children: React.ReactNode[]; visible: number; fill?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState<number | null>(null);
  const [step, setStep] = useState(150);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const cards = [...el.querySelectorAll<HTMLElement>(".agent-card")];
      // Same card height the resize handles use, also for an empty box.
      const sample = cards[0] ?? document.querySelector<HTMLElement>(".board .agent-card");
      if (sample) setStep(sample.getBoundingClientRect().height + 8);
      if (cards.length <= visible) return setMax(null);
      // Up to the top of the first hidden card's bundle (or the card itself), so `visible` cards show.
      const top = (e: HTMLElement) => e.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      setMax(top(cards[visible]) - 4);
    };
    measure();
    const ro = new ResizeObserver(measure);
    for (const item of [...el.querySelectorAll(".agent-card")].slice(0, visible + 1)) ro.observe(item);
    return () => ro.disconnect();
  }, [children.length, visible]);
  return (
    <div
      className="card-grid card-list"
      ref={ref}
      // A box the user sized keeps that height even with fewer cards (or none) in it.
      style={{ ...(max ? { maxHeight: max } : {}), ...(fill ? { minHeight: visible * step - 8 } : {}) }}
    >
      {children}
    </div>
  );
}


/**
 * Drop target around one card: dropping another card above or below it places it there,
 * moving it into this box first when it came from another group.
 */
export function CardSlot({
  cardKey,
  groupId,
  keys,
  byKey,
  boards,
  children,
}: {
  cardKey: string;
  groupId: string | null;
  keys: string[];
  byKey: Map<string, Agent>;
  boards: Boards;
  children: React.ReactNode;
}) {
  const [side, setSide] = useState<"before" | "after" | null>(null);
  return (
    <div
      className={`card-slot ${side ? `drop-${side}` : ""}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
        e.preventDefault();
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        setSide(e.clientY < r.top + r.height / 2 ? "before" : "after");
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setSide(null);
      }}
      onDrop={(e) => {
        const where = side;
        setSide(null);
        const dropped = readDrop(e);
        if (!dropped) return;
        e.preventDefault();
        e.stopPropagation();
        const moved = `${dropped.hostId}:${dropped.id}`;
        if (moved === cardKey) return;
        const rest = keys.filter((k) => k !== moved);
        const at = rest.indexOf(cardKey) + (where === "after" ? 1 : 0);
        rest.splice(Math.max(0, at), 0, moved);
        void (async () => {
          const agent = byKey.get(moved);
          const current = agent ? (placementOf(agent, boards, byKey)?.groupId ?? null) : null;
          if (current !== groupId) await api.assign({ kind: "agent", hostId: dropped.hostId, id: dropped.id }, groupId);
          await api.setItemOrder(groupId ?? "unmapped", rest);
          toManual();
        })();
      }}
    >
      {children}
    </div>
  );
}

/** A box's card list, as tall as the box's chosen number of cards. */
export function BoxCards({ boxId, children }: { boxId: string; children: React.ReactNode[] }) {
  const [size, , , sized] = useBoxSize(boxId);
  if (!children.length && !sized) return null;
  return (
    <CardList visible={size.h} fill={sized} memoryKey={boxId}>
      {children}
    </CardList>
  );
}
