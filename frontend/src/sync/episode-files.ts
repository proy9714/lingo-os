// Podcast episodes kept as files inside the Android app, through its own MediaFile plugin
// (android/.../MediaFilePlugin.java): a browser may not read most publishers' files, and an hour of sound is too much to
// carry through the page. The player gets the file's address and can jump anywhere in it.
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

import { getMedia, getPack } from "./packs";
import { isNativeApp } from "./remote";

interface Kept {
  name: string;
  bytes: number;
  partial: boolean;
}

interface MediaFilePlugin {
  download(options: { name: string; url: string; maxBytes: number; wifiOnly: boolean }): Promise<{ name: string; bytes: number }>;
  cancel(options: { name: string }): Promise<void>;
  list(): Promise<{ files: Kept[]; folder: string; free: number }>;
  remove(options: { name: string }): Promise<void>;
  addListener(event: "progress", listener: (now: { name: string; bytes: number; total: number }) => void): Promise<PluginListenerHandle>;
}

const MediaFile = registerPlugin<MediaFilePlugin>("MediaFile");

/** Episodes can be kept as files here: in the Android app (an older one hasn't the plugin). */
export const keepsFiles = () => isNativeApp() && Capacitor.isPluginAvailable("MediaFile");

export const listFiles = () => MediaFile.list();
export const removeFile = (name: string) => MediaFile.remove({ name });
export const cancelFile = (name: string) => MediaFile.cancel({ name });

/** Download into a file. Rejects with an error whose `code` says why (episode-rules.ts explain). */
export async function downloadFile(
  options: { name: string; url: string; maxBytes: number; wifiOnly: boolean }, onProgress: (bytes: number, total: number) => void,
): Promise<number> {
  const listener = await MediaFile.addListener("progress", (now) => {
    if (now.name === options.name) onProgress(now.bytes, now.total);
  });
  try {
    return (await MediaFile.download(options)).bytes;
  } finally {
    void listener.remove();
  }
}

/** The recording saved on this device for an item, as an address to play: its file, or the copy an earlier version (or
 * a browser) keeps in the page's storage. `done` when the player no longer needs it. Null: nothing saved. */
export async function savedRecording(id: number): Promise<{ url: string; done: () => void } | null> {
  if (keepsFiles()) {
    try {
      const name = (await getPack(id))?.file;
      if (name) {
        const { files, folder } = await listFiles();
        if (files.some((f) => f.name === name && !f.partial)) return { url: Capacitor.convertFileSrc(`${folder}/${name}`), done: () => undefined };
      }
    } catch {
      // the file can't be read: play from the web as usual
    }
  }
  const blob = await getMedia(id);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  return { url, done: () => URL.revokeObjectURL(url) };
}
