// Hold a word, then drag over the ones beside it: how a phrase is picked with a finger. A quick swipe still scrolls.
import { tick } from "./haptic";

const HOLD_MS = 380;
const SLOP = 10; // px a resting finger may wander

export interface HoldHandlers {
  onRange: (range: [number, number] | null) => void;
  onPick: (from: number, to: number) => void;
}

function wordAt(line: HTMLElement, x: number, y: number): number | null {
  const word = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-word]");
  return word && line.contains(word) ? Number(word.dataset.word) : null;
}

export function holdToSelect(line: HTMLElement, handlers: () => HoldHandlers): () => void {
  let timer = 0;
  let begin: { x: number; y: number } | null = null;
  let range: [number, number] | null = null;
  const reset = () => {
    window.clearTimeout(timer);
    begin = null;
    if (range) handlers().onRange(null);
    range = null;
  };
  const down = (event: TouchEvent) => {
    reset();
    if (event.touches.length !== 1) return;
    const { clientX: x, clientY: y } = event.touches[0];
    const word = wordAt(line, x, y);
    if (word === null) return;
    begin = { x, y };
    timer = window.setTimeout(() => {
      range = [word, word];
      tick();
      handlers().onRange(range);
    }, HOLD_MS);
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || !begin) return;
    if (!range) {
      if (Math.hypot(touch.clientX - begin.x, touch.clientY - begin.y) > SLOP) reset(); // it's a scroll
      return;
    }
    if (event.cancelable) event.preventDefault();
    const word = wordAt(line, touch.clientX, touch.clientY);
    if (word !== null && word !== range[1]) {
      range = [range[0], word];
      handlers().onRange(range);
    }
  };
  const up = (event: TouchEvent) => {
    const picked = range;
    reset();
    if (!picked) return;
    event.preventDefault(); // no click after it: that would look up the one word
    handlers().onPick(picked[0], picked[1]);
  };
  const menu = (event: Event) => {
    if (begin) event.preventDefault();
  };
  line.addEventListener("touchstart", down, { passive: true });
  line.addEventListener("touchmove", move, { passive: false });
  line.addEventListener("touchend", up);
  line.addEventListener("touchcancel", reset);
  line.addEventListener("contextmenu", menu);
  return () => {
    reset();
    line.removeEventListener("touchstart", down);
    line.removeEventListener("touchmove", move);
    line.removeEventListener("touchend", up);
    line.removeEventListener("touchcancel", reset);
    line.removeEventListener("contextmenu", menu);
  };
}
