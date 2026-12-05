import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { relayApi, syncFilesApi, type RelayStatus, type SyncFileResult } from "../api/client";
import { shareFile } from "../sync/share";
import { Button } from "./ui";

/**
 * Other ways to sync (docs/SYNC.md, phases 6 and 7), when the devices can't reach each other: a sync file moved any
 * way you like, (on the computer) a shared folder such as Syncthing, Dropbox or OneDrive that every device sees, and an
 * optional sync account on a relay that keeps your changes encrypted.
 * `phone`: the phone's own copy writes and reads the files; otherwise the computer does.
 */
export function SyncFilesPanel({ phone = false }: { phone?: boolean }) {
  return (
    <details className="well rounded-xl p-3 text-sm">
      <summary className="cursor-pointer font-semibold">Other ways to sync</summary>
      <div className="mt-2 flex flex-col gap-4 text-ink-2">
        <SyncFile phone={phone} />
        {!phone && <SyncFolder />}
        <SyncAccount phone={phone} />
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
          accept=".lingo,application/octet-stream,application/json"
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

const input = "rounded-lg border border-white/14 bg-surface p-2 text-sm text-ink";

/** An optional sync account: your changes, encrypted on this device, kept on a relay you choose (phase 7). */
function SyncAccount({ phone }: { phone: boolean }) {
  const qc = useQueryClient();
  const local = () => import("../local/phone");
  const status = useQuery({
    queryKey: ["sync-relay", phone],
    queryFn: (): Promise<RelayStatus> => (phone ? local().then((m) => m.relayInfo()) : relayApi.status()),
    refetchInterval: 60_000,
  });
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [invite, setInvite] = useState("");
  const done = (data: RelayStatus) => {
    qc.setQueryData(["sync-relay", phone], data);
    setPassphrase("");
  };
  const signIn = useMutation({
    mutationFn: async () =>
      phone ? (await local()).relaySignIn(url.trim(), name, passphrase, invite || null) : relayApi.signIn(url.trim(), name, passphrase, invite || null),
    onSuccess: (data) => {
      done(data);
      void qc.invalidateQueries();
    },
  });
  const run = useMutation({
    mutationFn: async () => (phone ? (await local()).relaySyncNow() : relayApi.run()),
    onSettled: () => void qc.invalidateQueries(),
  });
  const signOut = useMutation({
    mutationFn: async (deleteAccount: boolean) => (phone ? (await local()).relaySignOut(deleteAccount) : relayApi.signOut(deleteAccount)),
    onSuccess: done,
  });
  const data = status.data;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-xs leading-relaxed">
        <strong>Sync account (optional).</strong> Sign every device in to the same account on a relay (one you or a friend runs
        with <code>lingo relay serve</code>), and they sync through it from anywhere, even if they're never on at the same time.
        Your changes are encrypted on the device with your passphrase: the relay can't read them, and never sees the passphrase.
        If you forget it, nobody can get your changes back from the relay (your data on each device stays).
      </p>
      {data?.signed_in ? (
        <>
          <p className="text-xs">
            Signed in as <strong>{data.name}</strong> on <code className="break-all">{data.url}</code>
            {data.last &&
              ` · last sync ${new Date(data.last.at).toLocaleString()}: ${data.last.ok ? `${data.last.applied ?? 0} new, ${data.last.sent ?? 0} sent` : data.last.error}`}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={run.isPending} onClick={() => run.mutate()}>
              {run.isPending ? "Syncing…" : "Sync now"}
            </Button>
            <Button variant="ghost" disabled={signOut.isPending} onClick={() => signOut.mutate(false)}>
              Sign out here
            </Button>
            <Button
              variant="ghost"
              disabled={signOut.isPending}
              onClick={() => {
                if (window.confirm("Delete everything the relay keeps for this account? Your data on each device stays.")) signOut.mutate(true);
              }}
            >
              Delete the account
            </Button>
          </div>
        </>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs sm:col-span-2">
            Relay address
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://relay.example.org" className={input} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Account name
            <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" className={input} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Passphrase (8+ characters)
            <input type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="new-password" className={input} />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            Invite code (if the relay asks)
            <input value={invite} onChange={(e) => setInvite(e.target.value)} className={input} />
          </label>
          <div className="flex items-end">
            <Button disabled={signIn.isPending || !url.trim() || !name.trim() || passphrase.length < 8} onClick={() => signIn.mutate()}>
              {signIn.isPending ? "Signing in…" : "Sign in"}
            </Button>
          </div>
        </div>
      )}
      {[signIn, run, signOut].map((m, i) => m.isError && <p key={i} className="text-xs text-red-200">{m.error.message}</p>)}
    </div>
  );
}
