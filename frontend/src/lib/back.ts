// Android's back button (and back gesture), as in any app: it closes what's open on top (a sheet, a word's lookup),
// then goes back a page, then to Today, and only from Today does it leave the app.
import { useEffect, useRef } from "react";

const open: (() => void)[] = [];

/** While `active`, Back calls `close` instead of leaving the page. The last one opened closes first. */
export function useBackHandler(active: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!active) return;
    const handler = () => latest.current();
    open.push(handler);
    return () => {
      const at = open.lastIndexOf(handler);
      if (at >= 0) open.splice(at, 1);
    };
  }, [active]);
}

export const TABS = ["/", "/watch", "/listen", "/read", "/more"] as const;

/** Where a page sits, for Back when there's no page to go back to (the app was opened on it). */
export function parentOf(pathname: string): (typeof TABS)[number] {
  if (pathname.startsWith("/watch/")) return "/watch";
  if (pathname.startsWith("/listen/")) return "/listen";
  if (pathname.startsWith("/read/")) return "/read";
  return (TABS as readonly string[]).includes(pathname) ? "/" : "/more";
}

export interface Navigation {
  path(): string;
  search(): string;
  canGoBack(): boolean;
  back(): void;
  replace(path: string): void;
}

/** What Back does now; true when it should leave the app. */
export function goBack(nav: Navigation): boolean {
  const top = open.at(-1);
  if (top) {
    top();
    return false;
  }
  const path = nav.path();
  if (path === "/") return true;
  // a main page goes to Today (not through every tab you've visited); a page inside one goes back where you came from
  if ((TABS as readonly string[]).includes(path)) nav.replace("/");
  else if (nav.canGoBack()) nav.back();
  else nav.replace(nav.search().includes("section=") ? path : parentOf(path));
  return false;
}

/** Take over Android's back button. The app is put in the background, not closed, so what's playing plays on. */
export async function watchBackButton(nav: Navigation): Promise<void> {
  const { App } = await import("@capacitor/app");
  await App.addListener("backButton", () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    if (goBack(nav)) void App.minimizeApp();
  });
}
