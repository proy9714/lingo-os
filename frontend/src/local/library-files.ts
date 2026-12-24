// The files behind your books and manga, on the phone's own disk (OPFS), laid out as in the computer's library folder
// (backend/app/services/reading.py, manga.py): "library/books/de/1a2b3c4d5e_Buch.epub". Only their list, and what you
// did with them, is in the database; a file is read when it's needed, so it never takes the phone's memory.

export interface Disk {
  write(path: string, data: Blob | Uint8Array<ArrayBuffer>): Promise<void>;
  read(path: string): Promise<Blob | null>;
  /** a file, or a folder with all that's in it; nothing there is fine */
  remove(path: string): Promise<void>;
  /** bytes still free for the app (null: not known) */
  free(): Promise<number | null>;
}

export class DiskError extends Error {}

const NO_ROOM = "There isn't enough space on this device. Make some room and try again.";
const isFull = (error: unknown) => error instanceof Error && (error.name === "QuotaExceededError" || /quota|space|full/i.test(error.message));

const opfs: Disk = {
  async write(path, data) {
    const parts = path.split("/");
    const name = parts.pop()!;
    try {
      let folder = await navigator.storage.getDirectory();
      for (const part of parts) folder = await folder.getDirectoryHandle(part, { create: true });
      const out = await (await folder.getFileHandle(name, { create: true })).createWritable();
      try {
        await out.write(data);
        await out.close();
      } catch (error) {
        await out.abort().catch(() => undefined);
        await folder.removeEntry(name).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      throw new DiskError(isFull(error) ? NO_ROOM : "The file couldn't be kept on this device.");
    }
  },
  async read(path) {
    const parts = path.split("/");
    const name = parts.pop()!;
    try {
      let folder = await navigator.storage.getDirectory();
      for (const part of parts) folder = await folder.getDirectoryHandle(part);
      return await (await folder.getFileHandle(name)).getFile();
    } catch {
      return null;
    }
  },
  async remove(path) {
    const parts = path.split("/");
    const name = parts.pop()!;
    try {
      let folder = await navigator.storage.getDirectory();
      for (const part of parts) folder = await folder.getDirectoryHandle(part);
      await folder.removeEntry(name, { recursive: true });
    } catch {
      // it wasn't there
    }
  },
  async free() {
    try {
      const { quota, usage } = await navigator.storage.estimate();
      return quota === undefined ? null : Math.max(0, quota - (usage ?? 0));
    } catch {
      return null;
    }
  },
};

let chosen: Disk | null | undefined;

/** The device's disk; null where the browser gives the app none (its texts are then kept in the database). */
export function disk(): Disk | null {
  if (chosen !== undefined) return chosen;
  const here = typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function" && typeof FileSystemFileHandle !== "undefined";
  return here && "createWritable" in FileSystemFileHandle.prototype ? opfs : null;
}

/** Another disk (the tests' own); undefined: the device's again. */
export function setDisk(other: Disk | null | undefined): void {
  chosen = other;
}

/** Refuse what can't fit before unpacking it, and ask the browser not to clear the library when space runs low. */
export async function needRoom(bytes: number): Promise<void> {
  if (typeof navigator !== "undefined") void navigator.storage?.persist?.().catch(() => undefined);
  const free = await disk()?.free();
  if (free !== null && free !== undefined && free < bytes * 1.05) throw new DiskError(NO_ROOM);
}

/** Every book and manga file, and what's half here of others (the phone's copy is being forgotten). */
export const removeLibrary = async () => {
  await disk()?.remove("library");
  await disk()?.remove("blobs"); // file-sync.ts
};

/** A path the database names, safe to open: inside the library, going nowhere else. */
export const inLibrary = (path: unknown): path is string =>
  typeof path === "string" && path.startsWith("library/") && !path.includes("\\") && !path.split("/").some((part) => !part || part === "." || part === "..");
