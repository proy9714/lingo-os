import { create } from "zustand";

import type { DismissAbout } from "../api/types";

export interface ToastAction {
  label: string;
  run: () => void;
}

/** Ask "how hard was it?" in the toast, for something just marked as watched or read. */
export interface ToastRating {
  itemId: number;
  kind: "video" | "text";
}

/** Something just hidden, to ask why (DismissReasons). */
export interface Hidden {
  id: number;
  title: string;
  kind: string;
  about: DismissAbout | null;
}

interface UiState {
  why: Hidden | null;
  askWhy: (hidden: Hidden) => void;
  closeWhy: () => void;
  quickLogOpen: boolean;
  openQuickLog: () => void;
  closeQuickLog: () => void;
  toast: string | null;
  toastAction: ToastAction | null;
  toastRating: ToastRating | null;
  toastMore: ToastAction | null;
  /** A short message at the bottom of the screen, optionally with one button (e.g. Undo), a difficulty rating and a second button. */
  showToast: (message: string, action?: ToastAction | null, rating?: ToastRating | null, more?: ToastAction) => void;
  clearToast: () => void;
}

export const useUi = create<UiState>((set) => ({
  quickLogOpen: false,
  openQuickLog: () => set({ quickLogOpen: true }),
  closeQuickLog: () => set({ quickLogOpen: false }),
  why: null,
  askWhy: (why) => set({ why }),
  closeWhy: () => set({ why: null }),
  toast: null,
  toastAction: null,
  toastRating: null,
  toastMore: null,
  showToast: (message, action, rating, more) => set({ toast: message, toastAction: action ?? null, toastRating: rating ?? null, toastMore: more ?? null }),
  clearToast: () => set({ toast: null, toastAction: null, toastRating: null, toastMore: null }),
}));
