import { useEffect, useRef, useState, type PointerEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";

import { useBackHandler } from "../lib/back";
import { Icon, type IconName } from "./Icon";
import { cx } from "./ui";

/**
 * A sheet from the bottom of the phone's screen. Drag its top down, tap outside, or press Back to close it.
 * `modal={false}` leaves the page behind usable (a word's lookup over the text).
 */
export function BottomSheet({
  open,
  onClose,
  label,
  title,
  modal = true,
  children,
  sheetRef,
  peek,
}: {
  open: boolean;
  onClose: () => void;
  label: string;
  title?: ReactNode;
  modal?: boolean;
  children: ReactNode;
  sheetRef?: Ref<HTMLElement>;
  /** Opens low, over less than half the screen; dragged up (or its handle tapped) it takes most of it. A new value lowers it again. */
  peek?: number;
}) {
  useBackHandler(open, onClose);
  const [drag, setDrag] = useState(0);
  const from = useRef<number | null>(null);
  const moved = useRef(0);
  const onHandle = useRef(false);
  const [tall, setTall] = useState(false);
  useEffect(() => setTall(false), [peek, open]);
  const returnFocus = useRef<Element | null>(null);
  // closed: it slides away with what it last showed, then goes
  const [leaving, setLeaving] = useState(false);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open); // (while drawing, not after: it was gone for a moment before it slid away)
    setLeaving(!open);
  }
  const last = useRef({ title, children });
  if (open) last.current = { title, children };
  useEffect(() => {
    if (!leaving) return;
    const timer = window.setTimeout(() => setLeaving(false), 200);
    return () => window.clearTimeout(timer);
  }, [leaving]);

  useEffect(() => {
    if (!open) return;
    setDrag(0);
    returnFocus.current = document.activeElement;
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    if (modal) document.documentElement.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      if (modal) document.documentElement.style.overflow = "";
      (returnFocus.current as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, modal]);

  if (!open && !leaving) return null;
  const shown = open ? { title, children } : last.current;
  const start = (event: PointerEvent<HTMLElement>) => {
    const target = event.target as HTMLElement;
    onHandle.current = Boolean(target.closest("[data-handle]"));
    if (!onHandle.current && target.closest("button, a, input, select")) return;
    from.current = event.clientY;
    moved.current = 0;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    if (from.current === null) return;
    moved.current = event.clientY - from.current;
    setDrag(Math.max(0, moved.current));
  };
  const end = () => {
    if (from.current === null) return;
    from.current = null;
    const by = moved.current;
    if (peek !== undefined && ((onHandle.current && Math.abs(by) < 6) || (tall ? by > 60 : by < -30))) setTall(!tall);
    else if (by > 90) return onClose();
    setDrag(0);
  };
  return createPortal(
    <>
      {modal && <div aria-hidden="true" className={cx("fixed inset-0 z-50 bg-black/60", open ? "sheet-scrim" : "sheet-scrim-out pointer-events-none")} onClick={onClose} />}
      <aside
        ref={sheetRef}
        role={modal ? "dialog" : undefined}
        aria-modal={modal || undefined}
        aria-label={label}
        inert={!open}
        data-tall={tall || undefined}
        className={cx("sheet fixed inset-x-0 bottom-0 mx-auto flex max-w-xl flex-col rounded-t-[28px]", open ? "anim-sheet" : "sheet-out", modal ? "z-50" : "z-40", modal || tall ? "max-h-[88dvh]" : peek !== undefined ? "max-h-[48dvh]" : "max-h-[62dvh]")}
        style={open && drag ? { transform: `translateY(${drag}px)`, transition: "none" } : { transition: "transform 0.2s var(--ease-out), max-height 0.25s var(--ease-out)" }}
      >
        <div className="shrink-0 cursor-grab touch-none pt-3" onPointerDown={start} onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
          {peek === undefined ? (
            <span aria-hidden="true" className="mx-auto block h-1 w-9 rounded-full bg-white/35" />
          ) : (
            <button
              type="button"
              data-handle
              aria-expanded={tall}
              aria-label={tall ? "Show less" : "Show more"}
              // a finger's tap is told apart from a drag above; this is for the keyboard and screen readers
              onClick={(event) => event.detail === 0 && setTall(!tall)}
              className="mx-auto -mt-3 -mb-2 grid h-7 w-24 touch-none place-items-center"
            >
              <span aria-hidden="true" className="block h-1 w-9 rounded-full bg-white/35" />
            </button>
          )}
          {shown.title ? <div className="px-5 pt-4 pb-3 text-xl font-semibold">{shown.title}</div> : <div className="h-3" />}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-[calc(var(--inset-bottom)+1rem)]">{shown.children}</div>
      </aside>
    </>,
    document.body,
  );
}

/** One line of a sheet's menu. */
export function SheetAction({ icon, children, note, onClick, active, disabled }: { icon: IconName; children: ReactNode; note?: string; onClick: () => void; active?: boolean; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="press flex min-h-14 w-full items-center gap-5 px-6 text-left disabled:opacity-50">
      <Icon name={icon} size={24} className={cx("shrink-0", active ? "fill-current text-accent" : "text-ink-2")} />
      <span className="min-w-0 flex-1">
        <span className="block text-base">{children}</span>
        {note && <span className="block text-[13px] text-ink-3">{note}</span>}
      </span>
    </button>
  );
}
