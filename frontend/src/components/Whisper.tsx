import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { api } from "../api/client";
import type { WhisperSettings } from "../api/types";
import { LoadError, Button, Chip, Panel, PanelTitle, Skeleton, cx } from "./ui";

const downloading = (data: WhisperSettings | undefined) =>
  !!data?.download && ["queued", "running"].includes(data.download.status);

/** The Whisper settings, polled while a model downloads so its progress (and then "downloaded") shows. */
function useWhisperSettings() {
  return useQuery({
    queryKey: ["whisper"],
    queryFn: api.whisper,
    refetchInterval: (q) => (downloading(q.state.data) ? 1000 : false),
  });
}

/** Settings: speech to text on this laptop, for videos without captions in your language and your own media. */
export function WhisperPanel() {
  const qc = useQueryClient();
  const settings = useWhisperSettings();
  const choose = useMutation({ mutationFn: api.chooseWhisper, onSuccess: (data) => qc.setQueryData(["whisper"], data) });
  const download = useMutation({ mutationFn: api.downloadWhisper, onSuccess: (data) => qc.setQueryData(["whisper"], data) });
  const data = settings.data;
  const active = downloading(data) ? data?.download : null;
  const failed = data?.download?.status === "failed" ? data.download : null;
  const chosen = data?.models.find((m) => m.id === data.model);
  const ready = !!chosen?.downloaded;
  return (
    <Panel aria-labelledby="t-whisper">
      <PanelTitle
        id="t-whisper"
        aside={data && <Chip tone={ready ? "good" : "neutral"}>{ready ? "on" : chosen ? "not downloaded" : "off"}</Chip>}
      >
        Transcription
      </PanelTitle>
      <p className="text-sm text-ink-2">
        Make a transcript on your computer (Whisper) for videos with no captions in your language and for your own audio and video
        files. Download a model once to make transcription possible; after that nothing is sent anywhere.
      </p>
      {settings.isError && !data ? (
        <LoadError what="the transcription settings" error={settings.error} onRetry={() => void settings.refetch()} />
      ) : !data ? (
        <Skeleton className="mt-3 h-20" />
      ) : (
        <div role="radiogroup" aria-label="Transcription model" className="mt-3 flex flex-col gap-2">
          {[{ id: null, label: "Off", size_mb: 0, downloaded: false }, ...data.models].map((m) => (
            <div
              key={m.id ?? "off"}
              className={cx(
                "flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border px-3 py-2 text-sm transition",
                data.model === m.id ? "border-accent/50 bg-accent/[0.07]" : "border-white/10 hover:bg-white/[0.04]",
              )}
            >
              {/* at least 12rem: on a phone the Download button goes below the label instead of squeezing it */}
              <label className="flex min-w-[12rem] flex-1 cursor-pointer items-center gap-3">
                <input
                  type="radio"
                  name="whisper-model"
                  checked={data.model === m.id}
                  disabled={choose.isPending}
                  onChange={() => choose.mutate(m.id)}
                  className="size-4 accent-[var(--accent)]"
                />
                <span className="flex-1">{m.label}</span>
              </label>
              {m.id &&
                (m.downloaded ? (
                  <span className="text-xs text-ink-3">downloaded</span>
                ) : active?.model === m.id ? (
                  <span className="text-xs text-ink-2" role="status">
                    {active.status === "queued" ? "starting download…" : `downloading… ${Math.round(active.progress * 100)}%`}
                  </span>
                ) : (
                  <Button
                    className="min-h-9 px-3 text-xs"
                    disabled={download.isPending || !!active}
                    onClick={() => download.mutate(m.id as string)}
                  >
                    Download ({m.size_mb} MB)
                  </Button>
                ))}
            </div>
          ))}
          {chosen && !chosen.downloaded && !active && (
            <p className="text-xs text-ink-3">Download the model you chose to make transcription possible.</p>
          )}
          {failed && !data.models.find((m) => m.id === failed.model)?.downloaded && (
            <p className="text-xs text-red-200">The download didn't finish: {failed.error}</p>
          )}
          {download.isError && <p className="text-xs text-red-200">{download.error.message}</p>}
        </div>
      )}
    </Panel>
  );
}

/** On a video without a transcript: make one with Whisper, with progress. */
export function TranscribeButton({ itemId }: { itemId: number }) {
  const qc = useQueryClient();
  const settings = useWhisperSettings();
  const [jobId, setJobId] = useState<number | null>(null);
  const start = useMutation({ mutationFn: () => api.transcribe(itemId), onSuccess: (r) => setJobId(r.job_id) });
  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api.job(jobId as number),
    enabled: jobId !== null,
    refetchInterval: (q) => (q.state.data && ["done", "failed"].includes(q.state.data.status) ? false : 1500),
  });
  const status = job.data?.status;
  useEffect(() => {
    if (status === "done") {
      void qc.invalidateQueries({ queryKey: ["transcript", itemId] });
      void qc.invalidateQueries({ queryKey: ["content-item", itemId] });
    }
  }, [status, qc, itemId]);

  if (!settings.data) return null;
  const chosen = settings.data.models.find((m) => m.id === settings.data.model);
  if (!chosen?.downloaded) {
    return (
      <p className="text-xs text-ink-3">
        {chosen
          ? "Transcription isn't possible yet: the Whisper model isn't downloaded. Download it in "
          : "No captions? Turn on and download a model in "}
        <Link to="/settings" hash="t-whisper" className="font-semibold text-accent hover:underline">
          Settings → Transcription
        </Link>
        {chosen ? "." : " to make a transcript on your computer."}
      </p>
    );
  }
  const busy = start.isPending || (jobId !== null && status !== "done" && status !== "failed");
  const waiting = status === "queued";
  const message = waiting
    ? "Waiting for Whisper to finish another transcription first (for example a podcast episode)."
    : (job.data?.result as { message?: string } | null)?.message;
  return (
    <div className="flex flex-col gap-1.5">
      <Button onClick={() => start.mutate()} disabled={busy}>
        {waiting ? "Waiting to transcribe…" : busy ? `Transcribing… ${Math.round((job.data?.progress ?? 0) * 100)}%` : "Transcribe with Whisper"}
      </Button>
      {busy && message && <p className="text-xs text-ink-3">{message}</p>}
      {status === "failed" && <p className="text-xs text-red-200">{job.data?.error}</p>}
      {start.isError && <p className="text-xs text-red-200">{start.error.message}</p>}
    </div>
  );
}
