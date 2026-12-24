// How far a book, PDF or manga volume being added on the phone has got, for the screens that show it. Small and with
// apart from it, so a screen can watch it without loading the phone's data code.
import { useSyncExternalStore } from "react";

export interface ImportProgress {
  name: string;
  step: string;
  /** 0 to 1; null when it can't be told */
  done: number | null;
}

let adding: ImportProgress | null = null;
let counting: ReadonlyMap<number, number> = new Map(); // item → how much of its words is counted
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function setAdding(next: ImportProgress | null): void {
  adding = next;
  changed();
}

export function setCounting(itemId: number, done: number | null): void {
  const next = new Map(counting);
  if (done === null) next.delete(itemId);
  else next.set(itemId, done);
  counting = next;
  changed();
}

/** What's being added now. */
export const useAdding = () => useSyncExternalStore(subscribe, () => adding, () => null);
/** The items whose words are being counted in the background, and how far that is (0 to 1). */
export const useCounting = () => useSyncExternalStore(subscribe, () => counting, () => counting);
