import { usePageTitle } from "../state/page";
import { Link, useParams } from "@tanstack/react-router";
import { useMemo } from "react";

import { useActiveLanguage, usePlaylist } from "../api/hooks";
import type { PlaylistEntry } from "../api/types";
import { LevelChip } from "../components/cards";
import { Icon } from "../components/Icon";
import { ListFooter } from "../components/ListFooter";
import { PlaylistLevel, PlaylistPicture, SavePlaylistButton, isChannelList, playlistThumb, useOpenVideo } from "../components/Playlists";
import { Spinner } from "../components/Suggestions";
import { Panel, Skeleton, cx } from "../components/ui";
import { displayTitle } from "../lib/nav";
import { useInfiniteList } from "../lib/useInfiniteList";

const CHECK_AHEAD = 24; // as services/playlists.py MEASURE_AHEAD: the next videos whose level is checked

/**
 * A YouTube playlist: its videos in order, each with its level once known and whether you've watched it. Save it and the
 * whole playlist goes to Watch later or Favourites (in order, readable offline); the next videos' levels are then
 * checked in the background and filled in here.
 */
export function PlaylistPage() {
  const { playlistId } = useParams({ from: "/watch/playlist/$playlistId" });
  const { code } = useActiveLanguage();
  const list = usePlaylist(code, playlistId);
  const entries = useMemo(() => list.data?.pages.flatMap((p) => p.entries) ?? [], [list.data]);
  const more = useInfiniteList(list, entries.length);
  const head = list.data?.pages[0];
  const open = useOpenVideo(code);

  // the videos being checked now: the next unwatched ones without a transcript (see services/playlists.to_measure)
  const checking = useMemo(() => {
    if (!head?.measuring) return new Set<string>();
    const ahead = entries.filter((e) => !e.item?.watched).slice(0, CHECK_AHEAD);
    return new Set(ahead.filter((e) => e.item && !e.item.transcript_kind && !e.item.captions).map((e) => e.video_id));
  }, [entries, head?.measuring]);

  const channel = isChannelList(playlistId);
  usePageTitle(channel ? "Channel" : "Playlist");
  if (list.isPending) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-56 rounded-[20px]" />
        <Skeleton className="h-96 rounded-[20px]" />
      </div>
    );
  }
  if (list.isError && !head) {
    return (
      <Panel role="alert" className="flex flex-col gap-3">
        <p className="text-sm">Couldn't open this {channel ? "channel" : "playlist"}: {list.error.message}</p>
        <Link to="/watch" className="text-sm font-semibold text-accent">
          ← Back to Watch
        </Link>
      </Panel>
    );
  }
  if (!head) return null;

  const summary = head.summary;
  const count = summary?.videos ?? head.count;
  const first = entries.find((e) => !e.item?.watched) ?? entries[0];
  const resume = summary?.next ? entries.find((e) => e.item?.id === summary.next?.id) ?? null : null;
  const target: PlaylistEntry | null = resume ?? first ?? null;
  const started = Boolean(summary && (summary.watched > 0 || (summary.next?.progress ?? 0) > 0.02));
  return (
    <div className="flex flex-col gap-5">
      <Link to="/watch" className="w-fit px-1 text-sm text-ink-3 hover:text-ink">
        ← Watch &amp; listen
      </Link>
      <header className="grid gap-5 rounded-[20px] border border-white/10 bg-white/[0.035] p-4 md:grid-cols-[minmax(0,360px)_1fr] md:p-5">
        <PlaylistPicture videoId={head.thumbnail_video ?? target?.video_id ?? null} count={count} size="hq" />
        <div className="flex min-w-0 flex-col gap-3">
          <div>
            <p className="flex items-center gap-1.5 text-xs font-semibold tracking-[0.08em] text-ink-3 uppercase">
              <Icon name="playlist" size={14} /> {channel ? "Channel, newest videos first" : "Playlist"}
            </p>
            <h1 className="mt-1 text-[24px] leading-tight font-bold tracking-tight">{displayTitle(head.title)}</h1>
            <p className="mt-1 text-sm text-ink-2">
              {[channel ? null : head.channel, count ? `${count} videos` : null, summary ? `${summary.watched} watched` : null].filter(Boolean).join(" · ")}
            </p>
          </div>
          {summary && (
            <div className="flex flex-col gap-2">
              <div className="h-1.5 overflow-hidden rounded-full bg-white/10" aria-label={`${summary.watched} of ${summary.videos} watched`}>
                <div className="h-full rounded-full bg-accent" style={{ width: `${summary.videos ? (summary.watched / summary.videos) * 100 : 0}%` }} />
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs text-ink-3">
                <PlaylistLevel summary={summary} />
                {head.measuring && (
                  <span className="inline-flex items-center gap-1.5 text-accent">
                    <Spinner /> checking the next videos' levels…
                  </span>
                )}
              </div>
            </div>
          )}
          <div className="mt-auto flex flex-wrap gap-2">
            {target && (
              <button
                type="button"
                disabled={open.isPending}
                onClick={() => open.mutate({ itemId: target.item?.id ?? null, videoId: target.video_id })}
                className="flex min-h-11 items-center gap-2 rounded-xl bg-white/10 px-4 text-sm font-semibold transition hover:bg-white/16 disabled:opacity-60"
              >
                {open.isPending && open.variables?.videoId === target.video_id ? <Spinner /> : <Icon name="playSolid" size={18} className="inline" />}{" "}
                {started ? `Continue: #${target.index}` : "Play from the start"}
              </button>
            )}
            <SavePlaylistButton lang={code} playlistId={head.playlist_id} title={head.title} saved={head.lists.includes("later")} list="later" />
            <SavePlaylistButton
              lang={code}
              playlistId={head.playlist_id}
              title={head.title}
              saved={head.lists.includes("favourites")}
              list="favourites"
            />
            <a
              href={head.url}
              target="_blank"
              rel="noreferrer noopener"
              className="flex min-h-11 items-center rounded-xl px-3 text-sm text-ink-3 transition hover:bg-white/8 hover:text-ink"
            >
              Open on YouTube ↗
            </a>
          </div>
          {!head.saved && (
            <p className="text-xs text-ink-3">
              {channel
                ? "Saving keeps the channel's newest videos in Watch later or Favourites as one list, and more of its videos are suggested to you."
                : "Saving puts every video in Watch later or Favourites, in this order, as one playlist; the next ones' levels are checked for you."}
            </p>
          )}
          {open.isError && (
            <p role="alert" className="text-sm text-red-200">
              {open.error.message}
            </p>
          )}
        </div>
      </header>

      {entries.length === 0 ? (
        <Panel>
          <p className="text-sm text-ink-2">This playlist has no videos that can be watched.</p>
        </Panel>
      ) : (
        <ol className="flex flex-col gap-1.5" aria-label="Videos">
          {entries.map((entry, n) => (
            <PlaylistRow
              key={`${entry.index}-${entry.video_id}`}
              entry={entry}
              n={n}
              current={summary?.next?.id !== undefined && entry.item?.id === summary.next.id}
              checking={checking.has(entry.video_id)}
              opening={open.isPending && open.variables?.videoId === entry.video_id}
              onOpen={() => open.mutate({ itemId: entry.item?.id ?? null, videoId: entry.video_id })}
            />
          ))}
        </ol>
      )}
      <div ref={more.sentinel} aria-hidden="true" />
      <ListFooter
        failed={more.failed}
        error={list.error?.message}
        onRetry={more.retry}
        atEnd={!list.hasNextPage && entries.length > 0}
        end={`That's the whole playlist (${entries.length} videos${count && count > entries.length ? `; ${count - entries.length} are private or deleted` : ""}).`}
      />
      {list.isFetchingNextPage && <Skeleton className="h-20 rounded-2xl" />}
    </div>
  );
}

function PlaylistRow({
  entry,
  n,
  current,
  checking,
  opening,
  onOpen,
}: {
  entry: PlaylistEntry;
  n: number;
  current: boolean;
  checking: boolean;
  opening: boolean;
  onOpen: () => void;
}) {
  const item = entry.item;
  const minutes = entry.duration_sec ? Math.round(entry.duration_sec / 60) : null;
  const inProgress = item && item.progress > 0.02 && item.progress < 0.9;
  const noCaptions = item?.captions === "none";
  return (
    <li className="anim-in" style={{ "--i": n % 24 } as React.CSSProperties}>
      <button
        type="button"
        onClick={onOpen}
        disabled={opening}
        aria-current={current ? "step" : undefined}
        className={cx(
          "group flex w-full items-center gap-3 rounded-2xl border p-2 text-left transition hover:border-white/16 hover:bg-white/[0.07] disabled:opacity-70",
          current ? "border-accent/45 bg-accent/[0.06]" : "border-transparent",
        )}
      >
        <span className={cx("w-8 shrink-0 text-center text-xs tabular-nums", current ? "font-bold text-accent" : "text-ink-3")}>
          {current ? <Icon name="playSolid" size={18} className="inline" /> : entry.index}
        </span>
        <span className="relative aspect-video w-[136px] shrink-0 overflow-hidden rounded-xl bg-black/40">
          <img
            src={playlistThumb(entry.video_id) ?? ""}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            className={cx("h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]", item?.watched && "opacity-55")}
          />
          {minutes !== null && <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[11px] font-semibold">{minutes} min</span>}
          {inProgress && (
            <span className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
              <span className="block h-full bg-accent" style={{ width: `${(item?.progress ?? 0) * 100}%` }} />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className={cx("line-clamp-2 text-sm leading-snug font-semibold", item?.watched && "text-ink-2")}>{displayTitle(entry.title)}</span>
          <span className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-ink-3">
            {item?.watched && <span className="rounded-full bg-emerald-400/85 px-2 py-0.5 text-[11px] font-bold text-emerald-950">watched</span>}
            {item && (item.coverage !== null || item.band) ? (
              <LevelChip band={item.band} coverage={item.coverage} estimated={item.estimated} />
            ) : checking ? (
              <span className="inline-flex items-center gap-1 text-ink-2">
                <Spinner className="size-3" /> checking level…
              </span>
            ) : noCaptions ? (
              <span className="text-warn">No captions in the language</span>
            ) : null}
            {item?.expected_unknown != null && item.coverage !== null && <span>≈ {Math.round(item.expected_unknown)} new words</span>}
            {opening && <span className="text-accent">Opening…</span>}
          </span>
        </span>
      </button>
    </li>
  );
}
