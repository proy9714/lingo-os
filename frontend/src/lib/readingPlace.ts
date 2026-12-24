// The very paragraph you were reading, on this device. The page itself is kept with the text and syncs; this only says
// where on it you were, so it's used only while the page is still the same one.

export interface Place {
  page: number;
  seq: number; // the paragraph at the top of the screen
  into: number; // how far into it, 0 to 1 (a paragraph can be longer than the screen)
}

const KEY = "lingo.reader.places";
const KEEP = 60; // texts, the latest ones

type Shelf = Pick<Storage, "getItem" | "setItem">;
const shelf = (): Shelf | null => (typeof window === "undefined" ? null : window.localStorage);

function all(store: Shelf | null): [number, Place][] {
  try {
    const saved: unknown = JSON.parse(store?.getItem(KEY) ?? "[]");
    return Array.isArray(saved) ? (saved as [number, Place][]) : [];
  } catch {
    return [];
  }
}

export function savePlace(id: number, place: Place, store = shelf()): void {
  try {
    store?.setItem(KEY, JSON.stringify([[id, place], ...all(store).filter(([other]) => other !== id)].slice(0, KEEP)));
  } catch {
    // storage full or closed: the page is still remembered
  }
}

export function placeIn(id: number, page: number, store = shelf()): Place | null {
  const place = all(store).find(([other]) => other === id)?.[1];
  return place && place.page === page && Number.isFinite(place.seq) ? place : null;
}

/** The paragraph at `top` (px from the top of the screen), from what's drawn. */
export function paragraphAt(boxes: Iterable<{ seq: number; top: number; bottom: number }>, top: number): Omit<Place, "page"> | null {
  for (const { seq, top: from, bottom } of boxes) {
    if (bottom <= top) continue;
    return { seq, into: Math.max(0, Math.min(1, (top - from) / Math.max(1, bottom - from))) };
  }
  return null;
}
