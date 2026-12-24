// A phone's disk kept in memory, for tests of what's stored on it.
import type { Disk } from "../../src/local/library-files.ts";

export function memoryDisk(): Disk & { files: Map<string, Blob> } {
  const files = new Map<string, Blob>();
  return {
    files,
    write: async (path, data) => void files.set(path, data instanceof Blob ? data : new Blob([data])),
    read: async (path) => files.get(path) ?? null,
    remove: async (path) => {
      for (const key of [...files.keys()]) if (key === path || key.startsWith(`${path}/`)) files.delete(key);
    },
    free: async () => null,
  };
}

export const fromBase64 = (data: string) => new Uint8Array(Buffer.from(data, "base64"));
