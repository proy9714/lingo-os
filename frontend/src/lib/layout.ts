import { useSyncExternalStore } from "react";

// the same rule as the `rail` variant in styles.css: a wide screen has the side rail, anything else the phone's layout
const query = typeof window === "undefined" ? null : window.matchMedia("(min-width: 48rem) and (pointer: fine), (min-width: 48rem) and (min-height: 32.5rem)");

const subscribe = (listener: () => void) => {
  query?.addEventListener("change", listener);
  return () => query?.removeEventListener("change", listener);
};

/** Whether the app shows its phone layout (app bar, bottom navigation, sheets) instead of the desktop one. */
export const usePhoneLayout = () => useSyncExternalStore(subscribe, () => (query ? !query.matches : false), () => false);
