// What texts are read on, on this device: cream paper, or a dark page for the evening.
import { useSyncExternalStore } from "react";

export type Paper = "cream" | "grey" | "black";

export const PAPERS: { id: Paper; label: string; page: string; swatch: string; words: "paper" | "dark" }[] = [
  { id: "cream", label: "Cream", page: "bg-[#f6f2ea] text-[#1f1d1a]", swatch: "bg-[#f6f2ea] text-[#1f1d1a]", words: "paper" },
  { id: "grey", label: "Grey", page: "bg-[#2a2c31] text-[#dddbd6]", swatch: "bg-[#2a2c31] text-[#dddbd6]", words: "dark" },
  { id: "black", label: "Black", page: "bg-black text-[#c6c3bd] border border-white/8", swatch: "bg-black text-[#c6c3bd]", words: "dark" },
];

const KEY = "lingo.reader.paper";
const listeners = new Set<() => void>();
let chosen: Paper | null = null; // also when the browser keeps nothing

function read(): Paper {
  if (chosen) return chosen;
  try {
    chosen = PAPERS.find((p) => p.id === window.localStorage.getItem(KEY))?.id ?? "cream";
  } catch {
    chosen = "cream";
  }
  return chosen;
}

export function setPaper(paper: Paper): void {
  chosen = paper;
  try {
    window.localStorage.setItem(KEY, paper);
  } catch {
    // not remembered
  }
  listeners.forEach((l) => l());
}

export function usePaper() {
  const id = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read,
    () => "cream" as const,
  );
  return PAPERS.find((p) => p.id === id) ?? PAPERS[0];
}
