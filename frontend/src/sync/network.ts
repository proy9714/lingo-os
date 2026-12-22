// Whether this device has a network connection. It has nothing to do with your computer being in reach
// (sync/remote.ts): away from home a phone reads articles and plays videos from the web itself, computer or not.
//
// In the Android app the answer is Android's own (@capacitor/network); the WebView's navigator.onLine counts too, so
// "no internet" is only said when both agree. No address is contacted to find out.
import { create } from "zustand";

interface NetworkState {
  internet: boolean;
  /** the connection is mobile data (known in the Android app only): what you didn't ask for waits for Wi-Fi */
  mobileData: boolean;
}

const fromBrowser = () => typeof navigator === "undefined" || navigator.onLine !== false;

export const useNetwork = create<NetworkState>(() => ({ internet: fromBrowser(), mobileData: false }));

/** There is an internet connection, as far as this device can tell. */
export const hasInternet = () => useNetwork.getState().internet;
export const onMobileData = () => useNetwork.getState().mobileData;

let fromAndroid = false; // what Android last said; false until it has answered
const listeners = new Set<(internet: boolean) => void>();

/** Called when the connection comes, goes or changes (Wi-Fi to mobile data): what's in reach may have changed. */
export function onNetworkChange(listener: (internet: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function update(changed: boolean) {
  const internet = fromAndroid || fromBrowser();
  const before = hasInternet();
  if (internet !== before) useNetwork.setState({ internet });
  if (changed || internet !== before) for (const listener of listeners) listener(internet);
}

/** Start following the connection (once, when the app starts). */
export async function watchNetwork(native: boolean): Promise<void> {
  window.addEventListener("online", () => update(true));
  window.addEventListener("offline", () => update(true));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && update(false));
  if (!native) return;
  try {
    const { Network } = await import("@capacitor/network");
    await Network.addListener("networkStatusChange", (status) => {
      fromAndroid = status.connected;
      useNetwork.setState({ mobileData: status.connectionType === "cellular" });
      update(true);
    });
    const status = await Network.getStatus();
    fromAndroid = status.connected;
    useNetwork.setState({ mobileData: status.connectionType === "cellular" });
    update(false);
  } catch {
    // no answer from Android: the WebView's own is used
  }
}
