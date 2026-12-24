// Save an item on this device for offline use (texts, books, manga, podcast episodes, transcripts), or remove it.
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { useUi } from "../state/ui";
import { usedAlone } from "../sync/remote";
import {
  cancelDownload,
  downloadItem,
  removeDownload,
  storagePlace,
  useDownloads,
  useSavedDownloads,
  type DownloadTarget,
} from "../sync/downloads";
import { Icon } from "./Icon";
import { cx } from "./ui";

export type { DownloadTarget };

const READ_ALONG = new Set(["youtube", "video"]); // the video itself can't be saved, its transcript can

export function DownloadButton({ item, compact = false }: { item: DownloadTarget; compact?: boolean }) {
  const { saved, jobs } = useSavedDownloads();
  const showToast = useUi((s) => s.showToast);
  const navigate = useNavigate();
  const job = jobs[item.id];
  const entry = saved[item.id];
  const [confirm, setConfirm] = useState(false);
  // a phone used on its own keeps podcast episodes itself, and has its texts already; other downloads are made by a
  // computer (one saved before stays removable)
  if (usedAlone() && !entry && !job && item.type !== "podcast_episode") return null;
  const place = storagePlace();
  const base = cx(
    "inline-flex items-center gap-1.5 rounded-full text-xs font-semibold transition",
    compact ? "px-2.5 py-1.5" : "px-3.5 py-2",
  );

  const save = async () => {
    await downloadItem(item);
    if (!useDownloads.getState().saved[item.id]) return; // cancelled, waiting, or it didn't work (the error shows below)
    // there's no file to look for: say where it went, and where to find it again
    showToast(`${READ_ALONG.has(item.type) ? "Transcript saved" : "Saved"} ${place}, not as a file in a folder`, {
      label: "Downloads",
      run: () => void navigate({ to: "/downloads" }),
    });
  };

  if (job?.waiting) {
    return (
      <button type="button" onClick={() => cancelDownload(item.id)} className={cx(base, "bg-white/8 text-ink-2 hover:bg-white/12")}
        title={`${job.label}: it goes on by itself. Press to cancel.`} aria-label={`${job.label}. Cancel the download`}>
        <Icon name="download" size={14} className="opacity-60" />
        {compact ? "Waiting" : job.label}
      </button>
    );
  }
  if (job && !job.error) {
    return (
      <button
        type="button"
        onClick={() => cancelDownload(item.id)}
        className={cx(base, "bg-white/8 text-ink-2 hover:bg-white/12")}
        title={`Saving ${place}, not as a file. Press to cancel.`}
      >
        <span className="relative inline-block size-3.5 rounded-full border-2 border-white/20">
          <span
            className="absolute inset-[-2px] rounded-full border-2 border-accent border-r-transparent border-b-transparent motion-safe:animate-spin"
            aria-hidden="true"
          />
        </span>
        {Math.round(job.progress * 100)}%{!compact && ` · ${job.label}`}
      </button>
    );
  }
  if (entry) {
    const transcriptOnly = entry.kind === "media" && !entry.hasRecording;
    return confirm ? (
      <span className="inline-flex items-center gap-1">
        <button
          type="button"
          onClick={() => void removeDownload(item.id).finally(() => setConfirm(false))}
          className={cx(base, "bg-orange-400/15 text-warn hover:bg-orange-400/25")}
        >
          Remove from this device
        </button>
        <button type="button" onClick={() => setConfirm(false)} className={cx(base, "text-ink-2 hover:bg-white/8")}>
          Keep
        </button>
      </span>
    ) : (
      <button
        type="button"
        onClick={() => setConfirm(true)}
        className={cx(base, "bg-emerald-400/15 text-good hover:bg-emerald-400/25")}
        title={`${transcriptOnly ? "The transcript is saved" : "Saved"} ${place} for offline use, not as a file. Downloads lists everything saved.`}
      >
        <Icon name="check" size={14} />
        {!compact && (transcriptOnly ? "Transcript saved" : "Saved offline")}
      </button>
    );
  }
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <button
        type="button"
        onClick={() => void save()}
        className={cx(base, "border border-white/16 bg-white/8 text-ink hover:bg-white/12")}
        title={
          READ_ALONG.has(item.type)
            ? `Save the transcript ${place} to read along offline (not as a file)`
            : `Save it ${place} to use offline (not as a file)`
        }
      >
        <Icon name="download" size={14} />
        {!compact && (READ_ALONG.has(item.type) ? "Save transcript" : "Download")}
      </button>
      {job?.error && <span className="text-xs text-warn">{job.error}</span>}
    </span>
  );
}
