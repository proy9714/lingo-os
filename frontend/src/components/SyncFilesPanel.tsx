import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { syncFilesApi, type SyncFileResult } from "../api/client";
import { chooseFolder } from "../sync/folder";
import { shareFile } from "../sync/share";
import { Button } from "./ui";

/**
 * Other ways to sync (docs/SYNC.md, phase 6), when the devices can't reach each other: a sync file moved any way you
 * like, and a shared folder such as Syncthing, Dropbox or OneDrive that every device sees.
 * `phone`: the phone's own copy writes and reads the files; otherwise the computer does.
 */
export function SyncFilesPanel({ phone = false }: { phone?: boolean }) {
  return (
    <details className="well rounded-xl p-3 text-sm">
      <summary className="cursor-pointer font-semibold">Other ways to sync</summary>
      <div className="mt-2 flex flex-col gap-4 text-ink-2">
        <SyncFile phone={phone} />
        {phone ? <PhoneSyncFolder /> : <SyncFolder />}
      </div>
    </details>
  );
}

const describe = (r: SyncFileResult) =>
  `From ${r.from}: ${r.applied.toLocaleString()} new change${r.applied === 1 ? "" : "s"}` +
  (r.duplicates ? `, ${r.duplicates.toLocaleString()} already here.` : ".") +
  (r.errors.length ? ` ${r.errors.length} couldn't be applied.` : "");

function SyncFile({ phone }: { phone: boolean }) {
  const qc = useQueryClient();
  const [passphrase, setPassphrase] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const save = useMutation({
    mutationFn: async () => {
      const made = phone
        ? await import("../local/phone").then((m) => m.makeSyncFile(passphrase || null))
        : await syncFilesApi.exportFile(passphrase || null);
      await shareFile(made.name, made.data);
      return made.entries;
    },
    onSuccess: (entries) => setMessage(`${entries.toLocaleString()} changes in the file.`),
    onError: (error) => setMessage(error instanceof Error ? error.message : "Couldn't make the file."),
  });
  const read = useMutation({
    mutationFn: async (file: File) =>
      phone
        ? await import("../local/phone").then(async (m) => m.readSyncFile(new Uint8Array(await file.arrayBuffer()), passphrase || null))
        : await syncFilesApi.importFile(file, passphrase || null),
    onSuccess: (result) => {
      setMessage(describe(result));
      void qc.invalidateQueries();
    },
    onError: (error) => setMessage(error instanceof Error ? error.message : "Couldn't read the file."),
  });
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs leading-relaxed">
        <strong>Sync file.</strong> Save your changes to a file and open it on the other device ({phone ? "send it with Quick Share, email or a chat" : "a USB stick, email, a chat"}); then
        do the same the other way. Opening a file twice changes nothing.
      </p>
      <label className="flex flex-col gap-1 text-xs">
        Passphrase (optional; the same on both devices)
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          autoComplete="off"
          className="rounded-lg border border-white/14 bg-surface p-2 text-sm text-ink"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={save.isPending} onClick={() => (setMessage(null), save.mutate())}>
          {save.isPending ? "Saving…" : "Save a sync file"}
        </Button>
        <Button variant="ghost" disabled={read.isPending} onClick={() => input.current?.click()}>
          {read.isPending ? "Reading…" : "Open a sync file"}
        </Button>
        <input
          ref={input}
          type="file"
          accept=".lingosync,application/octet-stream,application/json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) (setMessage(null), read.mutate(file));
          }}
        />
      </div>
      {message && <p className="text-xs">{message}</p>}
    </div>
  );
}

function SyncFolder() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["sync-folder"], queryFn: syncFilesApi.folder, refetchInterval: 60_000 });
  const [path, setPath] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const saveFolder = useMutation({
    mutationFn: (value: string | null) => syncFilesApi.setFolder(value, value ? passphrase || null : null),
    onSuccess: (data) => (qc.setQueryData(["sync-folder"], data), setPath(null)),
  });
  const run = useMutation({
    mutationFn: syncFilesApi.runFolder,
    onSuccess: () => void qc.invalidateQueries(),
  });
  const data = status.data;
  const shown = path ?? data?.path ?? "";
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs leading-relaxed">
        <strong>Shared folder.</strong> A folder every device sees a copy of (Syncthing, Dropbox, OneDrive, Google Drive). Lingo
        OS keeps its sync files in <code>lingo-sync</code> inside it and syncs every few minutes; the devices never need to be on
        at the same time. With a passphrase, the files are encrypted.
      </p>
      <label className="flex flex-col gap-1 text-xs">
        Folder on this computer
        <input
          value={shown}
          onChange={(e) => setPath(e.target.value)}
          placeholder="D:\Dropbox"
          className="rounded-lg border border-white/14 bg-surface p-2 font-mono text-xs text-ink"
        />
      </label>
      <label className="flex flex-col gap-1 text-xs">
        Passphrase (optional; the same on every device{data?.protected ? ", one is set" : ""})
        <input
          type="password"
          value={passphrase}
          onChange={(e) => setPassphrase(e.target.value)}
          autoComplete="off"
          className="rounded-lg border border-white/14 bg-surface p-2 text-sm text-ink"
        />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={saveFolder.isPending || !shown.trim()} onClick={() => saveFolder.mutate(shown.trim())}>
          Save folder
        </Button>
        {data?.path && (
          <>
            <Button variant="ghost" disabled={run.isPending} onClick={() => run.mutate()}>
              {run.isPending ? "Syncing…" : "Sync now"}
            </Button>
            <Button variant="ghost" onClick={() => saveFolder.mutate(null)}>
              Stop
            </Button>
          </>
        )}
      </div>
      {saveFolder.isError && <p className="text-xs text-red-200">{saveFolder.error.message}</p>}
      {run.isError && <p className="text-xs text-red-200">{run.error.message}</p>}
      {data?.last && (
        <p className="text-xs text-ink-3">
          Last sync {new Date(data.last.at).toLocaleString()}:{" "}
          {data.last.ok
            ? `${data.last.applied ?? 0} new changes, ${data.last.sent ?? 0} of yours written${data.last.waiting ? `, ${data.last.waiting} file(s) still arriving` : ""}.`
            : data.last.error}
        </p>
      )}
    </div>
  );
}

/** The phone's side of a shared folder: a folder chosen in Android's picker (Syncthing's, Google Drive's, an SD card),
 * as the app can't see files other apps put in its own Documents folder. */
function PhoneSyncFolder() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ["phone-sync-folder"], queryFn: () => import("../local/phone").then((m) => m.folderSyncInfo()), refetchInterval: 60_000 });
  const [passphrase, setPassphrase] = useState("");
  const choose = useMutation({
    mutationFn: async () => {
      const picked = await chooseFolder();
      if (!picked) return null;
      return import("../local/phone").then((m) => m.setSyncFolder(picked, passphrase || null));
    },
    onSuccess: (data) => {
      if (!data) return;
      qc.setQueryData(["phone-sync-folder"], data);
      run.mutate();
    },
  });
  const stop = useMutation({
    mutationFn: () => import("../local/phone").then((m) => m.setSyncFolder(null, null)),
    onSuccess: (data) => qc.setQueryData(["phone-sync-folder"], data),
  });
  const run = useMutation({
    mutationFn: () => import("../local/phone").then((m) => m.syncWithFolder()),
    onSettled: () => void qc.invalidateQueries(),
  });
  const data = status.data;
  if (data && !data.available) return null;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs leading-relaxed">
        <strong>Shared folder.</strong> A folder this phone and your computer both see a copy of (Syncthing, Google Drive, Dropbox):
        choose the same folder you chose on the computer. Lingo OS syncs with it when you open and leave the app and every few
        minutes, and the computer leaves the word lists and suggestions there for the phone. With a passphrase (the same as the
        computer's), the files are encrypted.
      </p>
      {!data?.native && <p className="text-xs text-ink-3">Choosing a folder works in the Android app.</p>}
      {data?.native && (
        <>
          <label className="flex flex-col gap-1 text-xs">
            Passphrase (optional; the same on every device{data.protected ? ", one is set" : ""})
            <input
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="off"
              className="rounded-lg border border-white/14 bg-surface p-2 text-sm text-ink"
            />
          </label>
          {data.folder && <p className="text-xs">Syncing with <strong>{data.name ?? "the folder you chose"}</strong>.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={choose.isPending} onClick={() => choose.mutate()}>
              {data.folder ? "Choose another folder…" : "Choose a folder…"}
            </Button>
            {data.folder && (
              <>
                <Button variant="ghost" disabled={run.isPending} onClick={() => run.mutate()}>
                  {run.isPending ? "Syncing…" : "Sync now"}
                </Button>
                <Button variant="ghost" onClick={() => stop.mutate()}>
                  Stop
                </Button>
              </>
            )}
          </div>
        </>
      )}
      {choose.isError && <p className="text-xs text-red-200">{choose.error.message}</p>}
      {data?.folder && data.last && (
        <p className="text-xs text-ink-3">
          Last sync {new Date(data.last.at).toLocaleString()}:{" "}
          {data.last.ok
            ? `${data.last.applied ?? 0} new changes, ${data.last.sent ?? 0} of yours written${data.last.packs ? ", word lists updated" : ""}${data.last.waiting ? `, ${data.last.waiting} file(s) still arriving` : ""}.`
            : data.last.error}
        </p>
      )}
    </div>
  );
}
