import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const ITEMS = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';

const visible = (el: HTMLElement) => el.offsetParent !== null || el.getClientRects().length > 0;
const itemsOf = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>(ITEMS)].filter((el) => !el.hasAttribute("disabled") && visible(el));

/**
 * Keyboard support for a hand-rolled menu (WAI-ARIA menu button):
 * on open, focus the checked item or the first one; ArrowUp/Down wrap, Home/End jump; Tab closes;
 * on close, focus goes back to the button that opened it. The menu's own Esc/outside-click handling stays.
 */
export function useMenuKeys(open: boolean, menu: RefObject<HTMLElement | null>, trigger: RefObject<HTMLElement | null>, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const opener = trigger.current;
    // The menu is often portaled and positioned after the first frame; focus once it is there.
    const focusFirst = () => {
      const el = menu.current;
      if (!el || el.contains(document.activeElement)) return;
      const items = itemsOf(el);
      const checked = items.find((i) => i.getAttribute("aria-checked") === "true");
      (checked ?? items[0] ?? el.querySelector<HTMLElement>(FOCUSABLE))?.focus({ preventScroll: true });
    };
    const raf = requestAnimationFrame(focusFirst);
    // Portaled menus are positioned (and made visible) a frame later; try again then.
    const later = setTimeout(focusFirst, 60);
    const onKey = (e: KeyboardEvent) => {
      const el = menu.current;
      if (!el || !el.contains(document.activeElement)) return;
      const items = itemsOf(el);
      const at = items.indexOf(document.activeElement as HTMLElement);
      const go = (i: number) => {
        e.preventDefault();
        items[(i + items.length) % items.length]?.focus();
      };
      if (e.key === "ArrowDown") go(at + 1);
      else if (e.key === "ArrowUp") go(at < 0 ? items.length - 1 : at - 1);
      else if (e.key === "Home") go(0);
      else if (e.key === "End") go(items.length - 1);
      else if (e.key === "Tab") closeRef.current();
    };
    // Esc closes the innermost thing first: this menu, not the pane behind it (see Shortcuts).
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", onKey);
    window.addEventListener("keydown", onEsc, true);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(later);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("keydown", onEsc, true);
      // Return focus only when it was in the menu (or nowhere), not when the user clicked elsewhere.
      const active = document.activeElement;
      const lost = !active || active === document.body || menu.current?.contains(active) || !document.contains(active);
      if (lost && opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, [open]);
}

/**
 * While `active`: focus moves into `box`, Tab and Shift+Tab stay inside it, and when it ends focus
 * returns to `returnTo` (or whatever had focus before).
 */
export function useFocusTrap(active: boolean, box: RefObject<HTMLElement | null>, returnTo?: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!active) return;
    const before = document.activeElement as HTMLElement | null;
    const raf = requestAnimationFrame(() => {
      const el = box.current;
      if (!el || el.contains(document.activeElement)) return;
      const first = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].find(visible);
      (first ?? el).focus({ preventScroll: true });
    });
    const onKey = (e: KeyboardEvent) => {
      const el = box.current;
      if (e.key !== "Tab" || !el) return;
      const list = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);
      if (!list.length) return e.preventDefault();
      const first = list[0];
      const last = list[list.length - 1];
      const inside = el.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey);
      const target = returnTo?.current ?? before;
      if (target && document.contains(target)) target.focus({ preventScroll: true });
    };
  }, [active]);
}

/** Closes a popover on a mouse press outside every element in `inside`. */
export function useDismiss(open: boolean, inside: Array<RefObject<HTMLElement | null>>, close: () => void): void {
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!inside.some((r) => r.current?.contains(t))) closeRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);
}

/** A menu button's popover: outside click and Esc close it, plus the keyboard behaviour of `useMenuKeys`. */
export function useMenu(
  open: boolean,
  close: () => void,
  refs: { inside: Array<RefObject<HTMLElement | null>>; menu: RefObject<HTMLElement | null>; trigger: RefObject<HTMLElement | null> },
): void {
  useDismiss(open, refs.inside, close);
  useMenuKeys(open, refs.menu, refs.trigger, close);
}

