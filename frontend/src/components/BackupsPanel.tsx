import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { backupsApi, type BackupLast, type Backups } from "../api/client";
import type { PhoneBackups } from "../local/phone";
import { isNativeApp, remoteConfig, usedAlone } from "../sync/remote";
import { RestoreBackup } from "./DataPanel";
import { Button, Chip, Panel, PanelTitle, Skeleton } from "./ui";

/**
 * Settings → Backups, on every device (docs/SYNC.md, phase 7): how often this device backs itself up (every day unless
 * you change it), to which folder, how many to keep; back up now; restore one. The computer does it in the background
 * (backend/app/services/backup.py), the phone while the app is open (local/phone.ts). Each device has its own settings.
 */
export function BackupsPanel() {
  const phone = isNativeApp() || Boolean(remoteConfig()) || usedAlone();
  return phone ? <PhoneBackupsPanel /> : <ComputerBackupsPanel />;
}

const EVERY: [number, string][] = [
  [0, "Off"],
  [1, "Every hour"],
  [6, "Every 6 hours"],
  [12, "Every 12 hours"],
  [24, "Every day"],
  [72, "Every 3 days"],
  [168, "Every week"],
];

const field = "min-h-10 rounded-lg border border-white/12 bg-black/30 px-2 text-ink outline-none focus:border-accent/60";

interface Listed {
  id: string; // what restoring it takes: a path on the computer, a name on the phone
  name: string;
  bytes: number;
  when: string | null;
  owner: "here" | "phone" | "computer" | null;
  restorable: boolean;
  error: string | null;
}

const size = (bytes: number) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "unknown date");

/** "2026-12-05-093000" in a file name, as a date (the phone's folder doesn't say when files were made otherwise). */
function dateInName(name: string): string | null {
  const m = /lingo-os-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(name);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString() : null;
}

function Shared(props: {
  device: "computer" | "phone";
  every: number;
  keep: number;
  last: BackupLast | null;
  nextAt: string | null;
  folder: React.ReactNode;
  listed: Listed[];
  listError: string | null;
  saving: boolean;
  onEvery: (hours: number) => void;
  onKeep: (keep: number) => void;
  backUp: { run: () => void; pending: boolean; error: string | null };
  restore: { run: (id: string) => void; pending: boolean; error: string | null; done: boolean };
  restoreFile: React.ReactNode;
}) {
  const [all, setAll] = useState(false);
  const [asking, setAsking] = useState<Listed | null>(null);
  const shown = all ? props.listed : props.listed.slice(0, 5);
  const chip = props.every ? <Chip tone="good">{EVERY.find(([h]) => h === props.every)?.[1].toLowerCase()}</Chip> : <Chip>off</Chip>;
  return (
    <Panel aria-labelledby="t-backups">
      <PanelTitle id="t-backups" aside={chip}>
        Backups
      </PanelTitle>
      <div className="flex flex-col gap-3 text-sm">
        <p className="leading-relaxed text-ink-2">
          This {props.device} backs itself up to a folder you choose. Restoring a backup puts it back exactly as it was then;
          your other devices keep their data and send back what they did since at the next sync.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-3">How often</span>
            <select value={props.every} disabled={props.saving} onChange={(e) => props.onEvery(Number(e.target.value))} className={field}>
              {EVERY.map(([hours, label]) => (
                <option key={hours} value={hours}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-ink-3">Keep the newest</span>
            <select value={props.keep} disabled={props.saving} onChange={(e) => props.onKeep(Number(e.target.value))} className={field}>
              {Array.from(new Set([3, 5, 7, 10, 14, 30, 60, 90, props.keep]))
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {n} backups
                  </option>
                ))}
            </select>
          </label>
        </div>
        {props.folder}
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={props.backUp.pending} onClick={props.backUp.run}>
            {props.backUp.pending ? "Backing up…" : "Back up now"}
          </Button>
          <span className="text-xs text-ink-3">
            {props.last?.ok_at ? `Last: ${when(props.last.ok_at)}` : "No backup yet."}
            {props.nextAt ? ` · next: ${when(props.nextAt)}` : ""}
          </span>
        </div>
        {props.backUp.error && <p className="text-xs text-red-200">{props.backUp.error}</p>}
        {props.last && !props.last.ok && props.last.error && !props.backUp.error && (
          <p role="alert" className="text-xs text-red-200">
            {props.last.error}
          </p>
        )}

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold text-ink-2">In the folder</span>
          {props.listError && <p className="text-xs text-red-200">{props.listError}</p>}
          {props.listed.length === 0 && !props.listError && <p className="text-xs text-ink-3">No backups there yet.</p>}
          <ul className="flex flex-col gap-1">
            {shown.map((b) => (
              <li key={b.id} className="flex items-center justify-between gap-2 rounded-lg bg-white/4 px-2.5 py-1.5 text-xs">
                <span className="min-w-0">
                  <span className="text-ink">{when(b.when)}</span>
                  <span className="text-ink-3">
                    {" "}
                    · {size(b.bytes)} · {b.owner === "here" ? `this ${props.device}` : b.owner === "phone" ? "a phone" : b.owner === "computer" ? "a computer" : b.error ?? "unknown"}
                  </span>
                </span>
                {b.restorable && (
                  <Button variant="ghost" disabled={props.restore.pending} onClick={() => setAsking(b)}>
                    Restore
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {props.listed.length > 5 && (
            <button type="button" className="self-start text-xs font-semibold text-accent hover:underline" onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show all ${props.listed.length}`}
            </button>
          )}
        </div>
        {asking && (
          <div role="alert" className="flex flex-col gap-2 rounded-xl border border-warn/40 bg-warn/10 p-3 text-ink-2">
            {props.restore.done ? (
              <p className="text-good">Restored. Opening it…</p>
            ) : (
              <>
                <p>
                  Put this {props.device} back as it was on <strong className="text-ink">{when(asking.when)}</strong>? What you did here
                  since is saved as a backup first.
                </p>
                <div className="flex gap-2">
                  <Button variant="primary" disabled={props.restore.pending} onClick={() => props.restore.run(asking.id)}>
                    {props.restore.pending ? "Restoring…" : "Yes, restore"}
                  </Button>
                  <Button variant="ghost" disabled={props.restore.pending} onClick={() => setAsking(null)}>
                    Cancel
                  </Button>
                </div>
              </>
            )}
            {props.restore.error && <p className="text-red-200">{props.restore.error}</p>}
          </div>
        )}
        {props.restoreFile}
      </div>
    </Panel>
  );
}

const restart = () => {
  // every page starts afresh from the restored data
  window.localStorage.removeItem("lingo.query-cache");
  window.setTimeout(() => window.location.replace("/"), 1500);
};

const message = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : null);

function ComputerBackupsPanel() {
  const qc = useQueryClient();
  const data = useQuery({ queryKey: ["backups"], queryFn: backupsApi.get, refetchInterval: 60_000 });
  const [folder, setFolder] = useState<string | null>(null);
  const saved = (next: Backups) => {
    qc.setQueryData(["backups"], next);
    setFolder(null);
  };
  const schedule = useMutation({ mutationFn: backupsApi.setSchedule, onSuccess: saved });
  const run = useMutation({ mutationFn: backupsApi.run, onSettled: () => void qc.invalidateQueries({ queryKey: ["backups"] }) });
  const restore = useMutation({ mutationFn: backupsApi.restore, onSuccess: restart });
  if (!data.data) {
    return (
      <Panel aria-labelledby="t-backups">
        <PanelTitle id="t-backups">Backups</PanelTitle>
        {data.isError ? <p className="text-sm text-red-200">{message(data.error)}</p> : <Skeleton className="h-40" />}
      </Panel>
    );
  }
  const plan = data.data.schedule;
  const shownFolder = folder ?? plan.folder ?? "";
  return (
    <Shared
      device="computer"
      every={plan.every_hours}
      keep={plan.keep}
      last={plan.last}
      nextAt={plan.next_at}
      saving={schedule.isPending}
      onEvery={(every_hours) => schedule.mutate({ every_hours })}
      onKeep={(keep) => schedule.mutate({ keep })}
      folder={
        <div className="flex flex-col gap-1">
          <span className="text-xs text-ink-3">Folder (a USB drive, a NAS, or a folder Syncthing, Dropbox or OneDrive keeps elsewhere)</span>
          <div className="flex flex-wrap gap-2">
            <input
              value={shownFolder}
              onChange={(e) => setFolder(e.target.value)}
              placeholder={plan.default_folder}
              className={`${field} min-w-0 flex-1 font-mono text-xs`}
            />
            <Button disabled={schedule.isPending || !shownFolder.trim() || shownFolder === plan.folder} onClick={() => schedule.mutate({ folder: shownFolder.trim() })}>
              Save
            </Button>
            {plan.folder && (
              <Button variant="ghost" disabled={schedule.isPending} onClick={() => schedule.mutate({ reset_folder: true })}>
                Use the default
              </Button>
            )}
          </div>
          <span className="text-xs text-ink-3">
            Now: <code className="break-all text-ink-2">{plan.folder_used}</code>
          </span>
          {schedule.isError && <span className="text-xs text-red-200">{message(schedule.error)}</span>}
        </div>
      }
      listed={data.data.backups.map((b) => ({
        id: b.path,
        name: b.name,
        bytes: b.bytes,
        when: b.created_at,
        owner: b.mine ? "here" : b.kind,
        restorable: b.kind === "computer",
        error: b.error,
      }))}
      listError={null}
      backUp={{ run: () => run.mutate(), pending: run.isPending, error: message(run.error) }}
      restore={{ run: (id) => restore.mutate(id), pending: restore.isPending, error: message(restore.error), done: restore.isSuccess }}
      restoreFile={
        <div className="flex flex-col gap-2">
          <a href="/api/data/export" download className="self-start">
            <Button tabIndex={-1} variant="ghost">
              Download a backup to keep elsewhere
            </Button>
          </a>
          <RestoreBackup />
        </div>
      }
    />
  );
}

function PhoneBackupsPanel() {
  const qc = useQueryClient();
  const local = () => import("../local/phone");
  const data = useQuery({ queryKey: ["phone-backups"], queryFn: async () => (await local()).backupInfo(), refetchInterval: 60_000 });
  const saved = (next: PhoneBackups) => qc.setQueryData(["phone-backups"], next);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["phone-backups"] });
  const schedule = useMutation({
    mutationFn: async (change: Parameters<Awaited<ReturnType<typeof local>>["setBackupSchedule"]>[0]) => (await local()).setBackupSchedule(change),
    onSuccess: saved,
  });
  const choose = useMutation({
    mutationFn: async () => {
      const { chooseFolder } = await import("../sync/folder");
      const picked = await chooseFolder();
      return picked ? (await local()).setBackupSchedule({ folder: picked }) : null;
    },
    onSuccess: (next) => next && saved(next),
  });
  const run = useMutation({
    mutationFn: async () => {
      const result = await (await local()).backUp(true);
      if (result && !result.ok) throw new Error(result.error ?? "Couldn't back up.");
      return result;
    },
    onSettled: refresh,
  });
  const restore = useMutation({ mutationFn: async (name: string) => (await local()).restoreListedBackup(name), onSuccess: restart });
  if (!data.data) {
    return (
      <Panel aria-labelledby="t-backups">
        <PanelTitle id="t-backups">Backups</PanelTitle>
        {data.isError ? <p className="text-sm text-red-200">{message(data.error)}</p> : <Skeleton className="h-40" />}
      </Panel>
    );
  }
  const info = data.data;
  if (!info.available) {
    return (
      <Panel aria-labelledby="t-backups">
        <PanelTitle id="t-backups">Backups</PanelTitle>
        <p className="text-sm text-ink-2">This phone keeps no copy of its own yet, so there's nothing here to back up.</p>
        <PhoneRestoreFile />
      </Panel>
    );
  }
  return (
    <Shared
      device="phone"
      every={info.schedule.every_hours}
      keep={info.schedule.keep}
      last={info.last}
      nextAt={info.next_at}
      saving={schedule.isPending}
      onEvery={(every_hours) => schedule.mutate({ every_hours })}
      onKeep={(keep) => schedule.mutate({ keep })}
      folder={
        <div className="flex flex-col gap-1">
          <span className="text-xs text-ink-3">Folder</span>
          <span className="text-xs text-ink-2">
            {info.where}
            {!info.schedule.folder && isNativeApp() && " (kept if the app is uninstalled)"}
          </span>
          {isNativeApp() && (
            <div className="flex flex-wrap gap-2">
              <Button disabled={choose.isPending} onClick={() => choose.mutate()}>
                Choose a folder…
              </Button>
              {info.schedule.folder && (
                <Button variant="ghost" disabled={schedule.isPending} onClick={() => schedule.mutate({ folder: null })}>
                  Use Documents/Lingo OS
                </Button>
              )}
            </div>
          )}
          {(schedule.isError || choose.isError) && <span className="text-xs text-red-200">{message(schedule.error ?? choose.error)}</span>}
        </div>
      }
      listed={info.backups.map((b) => ({
        id: b.name,
        name: b.name,
        bytes: b.bytes,
        when: dateInName(b.name) ?? (b.modified ? new Date(b.modified).toISOString() : null),
        owner: b.mine ? "here" : b.name.includes("-phone-") ? "phone" : b.name.includes("-computer-") ? "computer" : null,
        restorable: b.name.includes("-phone-"),
        error: null,
      }))}
      listError={info.error}
      backUp={{ run: () => run.mutate(), pending: run.isPending, error: message(run.error) }}
      restore={{ run: (id) => restore.mutate(id), pending: restore.isPending, error: message(restore.error), done: restore.isSuccess }}
      restoreFile={<PhoneRestoreFile />}
    />
  );
}

/** Restore a phone backup picked from anywhere (Files, Drive, a download): also on a phone that has nothing yet. */
export function PhoneRestoreFile() {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const restore = useMutation({
    mutationFn: async (picked: File) => (await import("../local/phone")).restoreBackup(new Uint8Array(await picked.arrayBuffer())),
    onSuccess: restart,
  });
  return (
    <div className="well flex flex-col gap-2 rounded-xl p-3 text-sm">
      <input
        ref={input}
        type="file"
        accept=".lingo,application/zip,application/octet-stream"
        className="sr-only"
        onChange={(e) => {
          setFile(e.target.files?.[0] ?? null);
          e.target.value = "";
          restore.reset();
        }}
      />
      {!file ? (
        <Button className="self-start" onClick={() => input.current?.click()}>
          Restore from a backup file…
        </Button>
      ) : restore.isSuccess ? (
        <p role="status" className="text-good">
          Restored this phone as it was on {when(restore.data.created_at)}. Opening it…
        </p>
      ) : (
        <div role="alert" className="flex flex-col gap-2 text-ink-2">
          <p>
            Put this phone back as it was in <strong className="text-ink">{file.name}</strong>? What's here now is backed up first.
          </p>
          <div className="flex gap-2">
            <Button variant="primary" disabled={restore.isPending} onClick={() => restore.mutate(file)}>
              {restore.isPending ? "Restoring…" : "Yes, restore"}
            </Button>
            <Button variant="ghost" disabled={restore.isPending} onClick={() => setFile(null)}>
              Cancel
            </Button>
          </div>
          {restore.isError && <p className="text-red-200">{message(restore.error)}</p>}
        </div>
      )}
    </div>
  );
}
