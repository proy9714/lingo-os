import { useEffect } from "react";
import { create } from "zustand";

/** One thing you can do on a page, as an icon in the phone's app bar. */
export interface PageAction {
  icon: "plus";
  label: string;
  run: () => void;
}

/** What the phone's app bar shows for the page on screen (components/PageHeader.tsx sets it). */
export const usePageBar = create<{ title: string; lang?: string; action?: PageAction }>(() => ({ title: "" }));

export function usePageTitle(title: string, lang?: string, action?: PageAction) {
  useEffect(() => {
    usePageBar.setState({ title, lang, action });
    // the action is told apart by its words: the function is new at every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, lang, action?.label]);
}
