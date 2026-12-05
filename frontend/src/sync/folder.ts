// A folder outside the app (docs/SYNC.md, phases 6 and 7): in the Android app, the phone's Documents/Lingo OS or a
// folder you chose, through the app's Folder plugin (android/.../FolderPlugin.java); in a browser, this browser's own
// storage (IndexedDB), as a browser can't write into a folder by itself.
import { registerPlugin } from "@capacitor/core";

import { isNativeApp } from "./remote";

export interface FolderFile {
  name: string;
  bytes: number;
  modified: number; // ms since 1970, 0 when not known
  dir: boolean;
}

interface FolderPlugin {
  chooseFolder(): Promise<{ folder: string; name: string }>;
  list(options: { folder: string | null; dir?: string }): Promise<{ files: FolderFile[] }>;
  write(options: { folder: string | null; path: string; data: string }): Promise<void>;
  read(options: { folder: string | null; path: string }): Promise<{ data: string }>;
  delete(options: { folder: string | null; path: string }): Promise<void>;
}

const Native = registerPlugin<FolderPlugin>("Folder");

export interface Folder {
  /** Shown to you: where the files go. */
  where: string;
  list(dir?: string): Promise<FolderFile[]>;
  write(path: string, data: Uint8Array): Promise<void>;
  read(path: string): Promise<Uint8Array>;
  remove(path: string): Promise<void>;
}

export function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function bytesOf(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Ask Android for a folder (Files, Syncthing's or Drive's folder, an SD card...); the app may keep using it. */
export async function chooseFolder(): Promise<{ folder: string; name: string } | null> {
  if (!isNativeApp()) return null;
  try {
    return await Native.chooseFolder();
  } catch (error) {
    if (error instanceof Error && /no folder chosen/.test(error.message)) return null;
    throw error;
  }
}

/** `folder`: null for the phone's Documents/Lingo OS (in a browser: this browser's storage), or a chosen folder. */
export function openFolder(folder: string | null, name: string | null = null): Folder {
  if (!isNativeApp()) return browserFolder();
  return {
    where: folder ? (name ?? "the folder you chose") : "Documents/Lingo OS on this phone",
    list: async (dir = "") => (await Native.list({ folder, dir })).files,
    write: (path, data) => Native.write({ folder, path, data: base64(data) }),
    read: async (path) => bytesOf((await Native.read({ folder, path })).data),
    remove: (path) => Native.delete({ folder, path }),
  };
}

// ------------------------------------------------------------------ in a browser: IndexedDB

const IDB = "lingo-folder";
const STORE = "files";

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(IDB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function asPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function browserFolder(): Folder {
  return {
    where: "this browser's storage",
    list: async (dir = "") => {
      const db = await idb();
      const prefix = dir ? `${dir.replace(/\/+$/, "")}/` : "";
      const store = db.transaction(STORE).objectStore(STORE);
      const keys = (await asPromise(store.getAllKeys())) as string[];
      const out = new Map<string, FolderFile>();
      for (const key of keys) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest.includes("/")) {
          const sub = rest.split("/")[0];
          out.set(sub, { name: sub, bytes: 0, modified: 0, dir: true });
        } else {
          const value = (await asPromise(db.transaction(STORE).objectStore(STORE).get(key))) as { data: ArrayBuffer; modified: number };
          out.set(rest, { name: rest, bytes: value.data.byteLength, modified: value.modified, dir: false });
        }
      }
      return [...out.values()];
    },
    write: async (path, data) => {
      const db = await idb();
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put({ data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), modified: Date.now() }, path);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    read: async (path) => {
      const db = await idb();
      const value = (await asPromise(db.transaction(STORE).objectStore(STORE).get(path))) as { data: ArrayBuffer } | undefined;
      if (!value) throw new Error(`not found: ${path}`);
      return new Uint8Array(value.data);
    },
    remove: async (path) => {
      const db = await idb();
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(path);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };
}
