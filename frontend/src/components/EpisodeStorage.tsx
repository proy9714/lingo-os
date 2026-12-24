// Downloads, in the Android app: how much room downloaded episodes may take, and whether mobile data may be used.
import { useState } from "react";

import { formatBytes, refreshDownloads, resumeEpisodes, useSavedDownloads } from "../sync/downloads";
import { allowMobileData, episodeLimitMb, LIMITS_MB, mobileDataAllowed, setEpisodeLimit } from "../sync/episodes";
import { Panel, PanelTitle, ProgressBar, cx } from "./ui";

const label = (mb: number) => (mb < 1024 ? `${mb} MB` : `${mb / 1024} GB`);

export function EpisodeStorage() {
  const { saved } = useSavedDownloads();
  const [limit, setLimit] = useState(episodeLimitMb);
  const [mobile, setMobile] = useState(mobileDataAllowed);
  const [problem, setProblem] = useState<string | null>(null);
  const used = Object.values(saved).filter((e) => e.type === "podcast_episode").reduce((sum, e) => sum + e.bytes, 0);

  const change = (mb: number) => {
    setLimit(mb);
    setProblem(null);
    void setEpisodeLimit(mb).catch(() => setProblem("The limit is saved, but older episodes couldn't be removed.")).then(refreshDownloads);
  };
  return (
    <Panel>
      <PanelTitle>Podcast episodes</PanelTitle>
      <ProgressBar value={Math.min(1, used / (limit * 1024 * 1024))} label={`${formatBytes(used)} of ${label(limit)} used`} />
      <p className="mt-2 text-sm text-ink-2">
        {used ? formatBytes(used) : "Nothing"} of {label(limit)} used. When it's full, the episodes you finished are removed first, the oldest first.
      </p>
      <label className="mt-2 flex min-h-12 items-center justify-between gap-4 text-[15px]">
        Storage limit
        <select value={limit} onChange={(e) => change(Number(e.target.value))} className="min-h-12 rounded-xl border border-white/14 bg-surface px-3 text-ink">
          {LIMITS_MB.map((mb) => <option key={mb} value={mb}>{label(mb)}</option>)}
        </select>
      </label>
      <button
        type="button"
        role="switch"
        aria-checked={mobile}
        onClick={() => {
          allowMobileData(!mobile);
          setMobile(!mobile);
          if (!mobile) resumeEpisodes(); // what waited for Wi-Fi goes on
        }}
        className="flex min-h-12 w-full items-center justify-between gap-4 text-left text-[15px]"
      >
        <span>
          Download on mobile data
          <span className="block text-xs text-ink-3">Off: downloads wait for Wi-Fi</span>
        </span>
        <span aria-hidden="true" className={cx("relative h-7 w-12 shrink-0 rounded-full transition", mobile ? "bg-accent" : "bg-white/16")}>
          <span className={cx("absolute top-1 left-1 size-5 rounded-full bg-white transition-transform", mobile && "translate-x-5")} />
        </span>
      </button>
      {problem && <p role="alert" className="mt-1 text-sm text-warn">{problem}</p>}
    </Panel>
  );
}
