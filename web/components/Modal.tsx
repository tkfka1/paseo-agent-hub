import { useEffect, useRef, type ReactNode } from "react";

/**
 * A modal on the native <dialog> (showModal): the rest of the page is inert, Tab stays inside,
 * Esc closes, and focus returns to what had it before. Clicking the backdrop closes it too.
 */
export function Modal({
  onClose,
  label,
  className = "",
  closeOnClick = false,
  children,
}: {
  onClose: () => void;
  label: string;
  className?: string;
  /** Any click closes (image zoom). Otherwise only the backdrop does. */
  closeOnClick?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const before = document.activeElement as HTMLElement | null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className={`overlay ${className}`}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        close.current();
      }}
      onMouseDown={(e) => !closeOnClick && e.target === e.currentTarget && close.current()}
      onClick={closeOnClick ? () => close.current() : undefined}
    >
      {children}
    </dialog>
  );
}
