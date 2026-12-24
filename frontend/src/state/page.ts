import { useEffect } from "react";
import { create } from "zustand";

import type { IconName } from "../components/Icon";

/** One thing you can do on a page, as an icon in the phone's app bar. */
export interface PageAction {
  icon: IconName;
  label: string;
  run: () => void;
}

/** What the phone's app bar shows for the page on screen (components/PageHeader.tsx sets it). */
export const usePageBar = create<{ title: string; lang?: string; action?: PageAction; hides?: boolean }>(() => ({ title: "" }));

/** `hides`: the app bar leaves while you scroll down (reading) and comes back when you scroll up. */
export function usePageTitle(title: string, lang?: string, action?: PageAction, hides = false) {
  useEffect(() => {
    usePageBar.setState({ title, lang, action, hides });
    // the action is told apart by its words: the function is new at every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, lang, action?.label, hides]);
}
