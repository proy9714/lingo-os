// Swipe a page of text sideways to turn it. Scrolling, dragging over a phrase (lib/holdSelect.ts) and Android's own
// Back gesture, which starts at the very edge of the screen, are left alone.
export type Side = "left" | "right";

const EDGE = 24; // px: from here it's Android's
const DECIDE = 12; // px a finger moves before it's clear which way it goes
const TURN = 56; // px that turn the page
const FLICK = 30; // px, when it was quick
const QUICK_MS = 250;

/** Whether a finger that has moved this far goes sideways, or null while it can't be told. */
export function goesSideways(x: number, y: number): boolean | null {
  if (Math.hypot(x, y) < DECIDE) return null;
  return Math.abs(x) > 1.6 * Math.abs(y);
}

/** Which way a finished swipe turns the page, if it does. */
export function swiped(x: number, y: number, ms: number): Side | null {
  if (Math.abs(x) < (ms < QUICK_MS ? FLICK : TURN) || Math.abs(x) < 1.6 * Math.abs(y)) return null;
  return x < 0 ? "left" : "right";
}

export interface SwipeHandlers {
  can: (side: Side) => boolean; // there's a page that way
  onSwipe: (side: Side) => void;
}

export function swipePages(el: HTMLElement, handlers: () => SwipeHandlers): () => void {
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");
  let from: { x: number; y: number; at: number } | null = null;
  let sideways = false;
  const settle = (slowly: boolean) => {
    from = null;
    if (sideways) {
      el.style.transition = slowly ? "transform 0.18s ease-out" : "";
      el.style.transform = "";
    }
    sideways = false;
  };
  const down = (event: TouchEvent) => {
    settle(false);
    const touch = event.touches[0];
    if (event.touches.length !== 1 || (window.visualViewport?.scale ?? 1) > 1.05) return; // zoomed in, a finger moves the page about
    if (touch.clientX < EDGE || touch.clientX > window.innerWidth - EDGE) return;
    from = { x: touch.clientX, y: touch.clientY, at: Date.now() };
  };
  const move = (event: TouchEvent) => {
    if (!from) return;
    if (event.defaultPrevented) return settle(true); // it's picking a phrase
    const x = event.touches[0].clientX - from.x;
    const y = event.touches[0].clientY - from.y;
    if (!sideways) {
      const way = goesSideways(x, y);
      if (way === null) return;
      if (!way) return settle(false);
      sideways = true;
      el.style.transition = "none";
    }
    if (still.matches) return;
    // the page comes along a little; hardly at all where there's no page that way
    el.style.transform = `translateX(${Math.round(x * (handlers().can(x < 0 ? "left" : "right") ? 0.4 : 0.1))}px)`;
  };
  const up = (event: TouchEvent) => {
    if (!from) return;
    const touch = event.changedTouches[0];
    const side = sideways && !event.defaultPrevented ? swiped(touch.clientX - from.x, touch.clientY - from.y, Date.now() - from.at) : null;
    const turns = side !== null && handlers().can(side);
    settle(!turns);
    if (turns) handlers().onSwipe(side);
  };
  const cancel = () => settle(true);
  el.addEventListener("touchstart", down, { passive: true });
  el.addEventListener("touchmove", move, { passive: true });
  el.addEventListener("touchend", up);
  el.addEventListener("touchcancel", cancel);
  return () => {
    settle(false);
    el.removeEventListener("touchstart", down);
    el.removeEventListener("touchmove", move);
    el.removeEventListener("touchend", up);
    el.removeEventListener("touchcancel", cancel);
  };
}
