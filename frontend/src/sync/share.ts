// Handing a file to the rest of the phone (docs/SYNC.md, phase 6): in the Android app, Android's share sheet (Quick
// Share, email, a chat, Drive...) through the app's own SyncFile plugin (android/.../SyncFilePlugin.java); in a
// browser, an ordinary download.
import { registerPlugin } from "@capacitor/core";

import { isNativeApp } from "./remote";

interface SyncFilePlugin {
  share(options: { name: string; data: string }): Promise<void>;
}

const SyncFile = registerPlugin<SyncFilePlugin>("SyncFile");

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function shareFile(name: string, data: Uint8Array<ArrayBuffer>): Promise<void> {
  if (isNativeApp()) {
    await SyncFile.share({ name, data: base64(data) });
    return;
  }
  const url = URL.createObjectURL(new Blob([data], { type: "application/octet-stream" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
