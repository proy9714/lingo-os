// Files on their way between this phone and another device, for the screens that show them. Small and apart, so a
// screen can watch it without loading the phone's data code.
import { useSyncExternalStore } from "react";

export interface Transfer {
  /** 0 to 1 */
  done: number;
  direction: "here" | "away";
}

let moving: ReadonlyMap<number, Transfer> = new Map();
const listeners = new Set<() => void>();

export function setTransfer(itemId: number, transfer: Transfer | null): void {
  const next = new Map(moving);
  if (transfer) next.set(itemId, transfer);
  else next.delete(itemId);
  moving = next;
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The items whose file is being fetched or sent now. */
export const useTransfers = () => useSyncExternalStore(subscribe, () => moving, () => moving);
