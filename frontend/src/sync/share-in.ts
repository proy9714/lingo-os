// Links and texts other apps share with this one (android/.../ShareInPlugin.java); components/ShareSheet.tsx asks what to do.
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { create } from "zustand";

import { readShared, type Shared } from "../lib/shared";

interface ShareInPlugin {
  take(): Promise<{ text?: string; subject?: string }>;
  addListener(event: "shared", listener: () => void): Promise<PluginListenerHandle>;
}

export const useShared = create<{ shared: Shared | null }>(() => ({ shared: null }));

export async function watchShares(): Promise<void> {
  const ShareIn = registerPlugin<ShareInPlugin>("ShareIn");
  const take = async () => {
    const { text, subject } = await ShareIn.take();
    const shared = text ? readShared(text, subject) : null;
    if (shared) useShared.setState({ shared });
  };
  await ShareIn.addListener("shared", () => void take().catch(() => undefined));
  await take(); // the app was opened by a share
}
