import { BottomSheet } from "../components/BottomSheet";
import { usePhoneLayout } from "../lib/layout";
import { PageHeader } from "../components/PageHeader";
import { useMutation } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import { api } from "../api/client";
import { useActiveLanguage, useContentMutation, useEvidence, useFeed, useLibrary, useMarkWatched, usePool, useSavedPlaylists } from "../api/hooks";
import type { ContentItem } from "../api/types";
import { DifficultyRating } from "../components/DifficultyRating";
import { ContentSearch, useSearchShown } from "../components/ContentSearch";
import { LaterList } from "../components/Later";
import { FavouritePlaylists, isChannelLink, playlistIdFrom } from "../components/Playlists";
import { GRID, SuggestionGrid } from "../components/Suggestions";
import { Button, Chip, Panel, PanelTitle, ProgressBar, Skeleton, Tabs, Thumb, tapOrClick } from "../components/ui";
import { formatDay, localDayOf } from "../lib/format";
import { displayTitle, useTabParam } from "../lib/nav";
import { useUi } from "../state/ui";
import { onPhone } from "../sync/remote";
import { useInfiniteList } from "../lib/useInfiniteList";
import { ListFooter } from "../components/ListFooter";

type WatchTab = "for-you" | "later" | "favourites" | "watched";

export function WatchPage() {
  const { code, language } = useActiveLanguage();
  const [tab, setTab] = useTabParam<WatchTab>(["for-you", "later", "favourites", "watched"]);
  const [adding, setAdding] = useState(false);
  const phone = usePhoneLayout();
  const searching = useSearchShown(code);
  const pool = usePool(code).data;
  // the tab shows the same total as the list under it (the pool counts only what's near your level)
  const forYou = useFeed(code, "watch").data?.pages[0]?.total ?? pool?.pools.watch ?? null;
  const watched = useLibrary(code, "watch", "watched", "").data?.pages[0]?.total;
  const laterVideos = useLibrary(code, "watch", "later", "").data?.pages[0]?.total;
  const laterPlaylists = useSavedPlaylists(code, "later").data?.playlists.length ?? 0;
  const later = (laterVideos ?? 0) + laterPlaylists;
  const favourites = useSavedPlaylists(code, "favourites").data?.playlists.length ?? 0;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Watch" action={{ icon: "plus", label: "Add a video", run: () => setAdding(true) }} intro={<>{language?.name} videos picked for your level, each with a transcript to look words up in: {tapOrClick()} a word and the
            video pauses while you look it up. Watching time counts only while a video actually plays.</>}>
        <Button variant={adding ? "secondary" : "primary"} aria-expanded={adding} onClick={() => setAdding((v) => !v)}>
          {adding ? "Close" : "+ Add a video"}
        </Button>
      </PageHeader>

      {phone ? (
        <BottomSheet open={adding} onClose={() => setAdding(false)} label="Add a video">
          <AddVideoPanel lang={code} />
        </BottomSheet>
      ) : (
        adding && (
          <div className="anim-in">
            <AddVideoPanel lang={code} />
          </div>
        )
      )}

      <ContentSearch key={code} lang={code} languageName={language?.name ?? ""} kind="video" />

      {!searching && (
        <>
          <Tabs<WatchTab>
            label="Videos"
            value={tab}
            onChange={setTab}
            items={[
              { value: "for-you", label: "For you", count: forYou },
              { value: "later", label: "Watch later", count: later || null },
              { value: "favourites", label: "Favourites", count: favourites || null },
              { value: "watched", label: "Watched", count: watched ?? null },
            ]}
          />

          <div key={tab} className="anim-fade">
            {tab === "for-you" ? (
              <SuggestionGrid key={code} lang={code} shelf="watch" />
            ) : tab === "later" ? (
              <LaterList lang={code} shelf="watch" />
            ) : tab === "favourites" ? (
              <FavouritePlaylists lang={code} />
            ) : (
              <WatchedTab lang={code} />
            )}
          </div>
        </>
      )}
    </div>
  );
}

function AddVideoPanel({ lang }: { lang: string }) {
  const [url, setUrl] = useState("");
  const playlistId = playlistIdFrom(url);
  const navigate = useNavigate();
  const add = useContentMutation((link: string) => api.addYouTube(lang, link));
  const openChannel = useMutation({
    mutationFn: (link: string) => api.openList(lang, link),
    onSuccess: ({ playlist_id }) => void navigate({ to: "/watch/playlist/$playlistId", params: { playlistId: playlist_id } }),
  });
  const scan = useContentMutation(() => api.scanMedia());
  return (
    <Panel aria-labelledby="t-add" className={onPhone() ? undefined : "grid gap-6 md:grid-cols-2"}>
      <div>
        <PanelTitle id="t-add">Add a YouTube video, playlist or channel</PanelTitle>
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            // a playlist link (without a video in it) opens the playlist: watch it in order, or save all of it
            if (playlistId && !/[?&]v=|youtu\.be\//.test(url)) void navigate({ to: "/watch/playlist/$playlistId", params: { playlistId } });
            else if (isChannelLink(url)) openChannel.mutate(url.trim());
            else if (url.trim()) add.mutate(url.trim(), { onSuccess: () => setUrl("") });
          }}
        >
          <label className="text-xs font-medium text-ink-2" htmlFor="yt-url">
            YouTube link
          </label>
          <div className="flex gap-2">
            <input
              id="yt-url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="A video, playlist or channel link"
              className="min-h-11 min-w-0 flex-1 rounded-xl border border-white/14 bg-surface px-3 text-sm text-ink placeholder:text-ink-3"
            />
            <Button type="submit" variant="primary" disabled={add.isPending || openChannel.isPending || !url.trim()}>
              {add.isPending ? "Adding…" : openChannel.isPending ? "Opening…" : "Add"}
            </Button>
          </div>
          {playlistId && /[?&]v=|youtu\.be\//.test(url) && (
            <p className="text-sm text-ink-2">
              This video is part of a playlist.{" "}
              <Link to="/watch/playlist/$playlistId" params={{ playlistId }} className="font-semibold text-accent underline">
                Open the whole playlist
              </Link>
            </p>
          )}
          {add.isError && <p role="alert" className="text-sm text-red-200">{add.error.message}</p>}
          {openChannel.isError && <p role="alert" className="text-sm text-red-200">{openChannel.error.message}</p>}
          {add.data && (
            <p className="text-sm text-good">
              Added “{add.data.title}”{add.data.transcript_kind ? " with its transcript. " : " (no captions in this language). "}
              <Link to="/watch/$itemId" params={{ itemId: String(add.data.id) }} className="font-semibold underline">
                Watch it now
              </Link>
            </p>
          )}
        </form>
      </div>
      {/* the media folder is on the computer: added there, the files sync to a paired phone */}
      {!onPhone() && (
        <div>
          <PanelTitle>Your own files</PanelTitle>
          <p className="text-sm text-ink-2">
            Put video or audio files in <code className="rounded bg-black/40 px-1">data\library\media\{lang}\</code>, with a same-named{" "}
            <code className="rounded bg-black/40 px-1">.srt</code> or <code className="rounded bg-black/40 px-1">.vtt</code> file for the
            transcript.
          </p>
          <Button className="mt-3" disabled={scan.isPending} onClick={() => scan.mutate(undefined)}>
            {scan.isPending ? "Scanning…" : "Scan the media folder"}
          </Button>
          {scan.data && (
            <p className="mt-2 text-sm text-ink-2">
              {scan.data.added.length} new file(s), {scan.data.with_subtitles} with subtitles.
              {scan.data.problems.length > 0 && ` Problems: ${scan.data.problems.join("; ")}`}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

function WatchedTab({ lang }: { lang: string }) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const list = useLibrary(lang, "watch", "watched", debounced);
  const items = useMemo(() => list.data?.pages.flatMap((p) => p.items) ?? [], [list.data]);
  const more = useInfiniteList(list, items.length);

  return (
    <div className="flex flex-col gap-4">
      <HistoryCard lang={lang} />
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="max-w-xl text-sm text-ink-3">
          Everything you've watched, newest first; never suggested again. Rate a few (very easy … very hard) and your
          suggestions adjust to your real level.
        </p>
        <label className="flex min-w-[240px] items-center rounded-xl border border-white/10 bg-black/25 px-3">
          <span className="sr-only">Search watched videos</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search titles, channels…"
            className="min-h-10 w-full bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          />
        </label>
      </div>
      {list.isPending ? (
        <Skeleton className="h-64 rounded-[20px]" />
      ) : list.isError && !list.data ? (
        <Panel role="alert">Could not load your videos: {list.error.message}</Panel>
      ) : items.length === 0 ? (
        <Panel>
          <p className="text-sm text-ink-2">{debounced ? "No watched video matches that." : "Nothing watched yet."}</p>
        </Panel>
      ) : (
        <ul className={GRID}>
          {items.map((item, n) => (
            <VideoCard key={item.id} item={item} index={n % 36} />
          ))}
        </ul>
      )}
      <div ref={more.sentinel} aria-hidden="true" />
      <ListFooter failed={more.failed} error={list.error?.message} onRetry={more.retry} />
      {list.isFetchingNextPage && <Skeleton className="h-40 rounded-[20px]" />}
    </div>
  );
}

function VideoCard({ item, index }: { item: ContentItem; index: number }) {
  const minutes = item.duration_sec ? Math.round(item.duration_sec / 60) : null;
  const thumb = item.source === "youtube" && item.external_id ? `https://i.ytimg.com/vi/${item.external_id}/mqdefault.jpg` : null;
  return (
    <li className="anim-in" style={{ "--i": index } as React.CSSProperties}>
      <Link
        to="/watch/$itemId"
        params={{ itemId: String(item.id) }}
        className="flex h-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/[0.045] transition hover:border-white/20 hover:bg-white/[0.08]"
      >
        <div className="relative aspect-video bg-black/40">
          <Thumb
            src={thumb}
            className="h-full w-full object-cover"
            fallback={<div className="flex h-full items-center justify-center text-sm text-ink-3">{item.type === "audio" ? "Audio" : item.source === "youtube" ? "Video" : "Local video"}</div>}
          />
          {minutes !== null && <span className="absolute right-2 bottom-2 rounded-md bg-black/75 px-1.5 py-0.5 text-xs">{minutes} min</span>}
          {item.progress > 0.02 && item.progress < 0.9 && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
              <div className="h-full bg-accent" style={{ width: `${item.progress * 100}%` }} />
            </div>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-2 p-3">
          <div className="line-clamp-2 text-sm leading-snug font-semibold">{displayTitle(item.title)}</div>
          <div className="text-xs text-ink-3">
            {item.creator ?? (item.source === "local" ? "Local file" : "")}
            {item.times_watched > 0 && ` · watched ${item.times_watched}×`}
            {item.last_watched_at && ` · ${formatDay(localDayOf(item.last_watched_at))}`}
            {item.times_watched === 0 && item.status === "finished" && " · marked as watched"}
          </div>
          <div className="mt-auto flex flex-wrap gap-1.5">
            {item.coverage !== null ? (
              <Chip tone="accent" className="px-2 py-0.5 text-[11px]">
                ≈ {Math.round(item.coverage * 100)}% known
              </Chip>
            ) : (
              <Chip className="px-2 py-0.5 text-[11px]">{item.transcript_kind ? "analysing…" : "no transcript yet"}</Chip>
            )}
            {item.expected_unknown !== null && (
              <Chip className="px-2 py-0.5 text-[11px]">≈ {Math.round(item.expected_unknown)} new words</Chip>
            )}
            {item.speech_wpm && <Chip className="px-2 py-0.5 text-[11px]">{Math.round(item.speech_wpm)} wpm</Chip>}
          </div>
        </div>
      </Link>
      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 px-1">
        {item.coverage !== null ? <DifficultyRating itemId={item.id} value={item.difficulty} compact /> : <span />}
        {Boolean(item.metadata?.marked_watched) && <UnmarkButton id={item.id} title={item.title} />}
      </div>
    </li>
  );
}

/** Take back an "Already watched": the video can be suggested again. */
function UnmarkButton({ id, title }: { id: number; title: string }) {
  const mark = useMarkWatched();
  const showToast = useUi((s) => s.showToast);
  return (
    <button
      type="button"
      disabled={mark.isPending}
      onClick={() =>
        mark.mutate(
          { id, watched: false },
          {
            onSuccess: () => showToast("Moved back to your suggestions.", { label: "Undo", run: () => mark.mutate({ id, watched: true }) }),
            onError: (error) => showToast(`Couldn't change it: ${error.message}`),
          },
        )
      }
      aria-label={`Not watched yet: ${title}`}
      className="rounded-lg px-2 py-1 text-xs font-semibold text-ink-3 transition hover:bg-white/8 hover:text-ink"
    >
      Not watched yet
    </button>
  );
}

function HistoryCard({ lang }: { lang: string }) {
  const evidence = useEvidence(lang);
  const start = useContentMutation(() => api.startHistory());
  const data = evidence.data;
  const job = data?.job;
  const running = job?.status === "queued" || job?.status === "running";
  if (evidence.isError && !data) return null; // the computer works this out: a phone on its own has nothing to show
  return (
    <Panel aria-labelledby="t-history">
      <PanelTitle id="t-history" aside={data && <Chip>{data.videos_analysed}/{data.videos_watched} analysed</Chip>}>
        What your videos contained
      </PanelTitle>
      {!data ? (
        <Skeleton className="h-[236px]" />
      ) : (
        <>
          {data.videos_analysed > 0 ? (
            <dl className="grid grid-cols-2 gap-2 text-sm">
              <div className="well rounded-xl p-3">
                <dt className="text-xs text-ink-3">Content words heard</dt>
                <dd className="mt-1 font-semibold">{data.content_words_heard.toLocaleString("en")}</dd>
              </div>
              <div className="well rounded-xl p-3">
                <dt className="text-xs text-ink-3">Words heard 10+ times</dt>
                <dd className="mt-1 font-semibold">{data.lemmas_heard_10_plus.toLocaleString("en")}</dd>
              </div>
              <div className="well col-span-2 rounded-xl p-3">
                <dt className="text-xs text-ink-3">Your usual videos need about</dt>
                <dd className="mt-1 font-semibold">
                  {data.vocabulary_for_90_percent ? `${data.vocabulary_for_90_percent.toLocaleString("en")} words` : "–"} for 90% of their words
                </dd>
              </div>
            </dl>
          ) : (
            <p className="text-sm text-ink-2">
              Fetch the captions of the videos you've watched to see what they contained. This feeds your starting level and
              colours words you've heard often as known.
            </p>
          )}
          {running && job && (
            <div className="mt-3">
              <ProgressBar value={job.progress} label="Fetching captions" />
              <p className="mt-1.5 truncate text-xs text-ink-3">{String(job.result?.message ?? "Starting…")}</p>
            </div>
          )}
          {job?.status === "done" && job.result && "fetched" in job.result && (
            <p className="mt-3 text-xs text-ink-3">
              Last run: {String(job.result.fetched)} fetched, {String(job.result.no_captions)} without captions,{" "}
              {String(job.result.errors)} errors.
            </p>
          )}
          <Button className="mt-3 w-full" disabled={running || start.isPending} onClick={() => start.mutate(undefined)}>
            {running ? "Working…" : data.videos_analysed < data.videos_watched ? "Fetch and analyse my watched videos" : "Check for new videos"}
          </Button>
        </>
      )}
    </Panel>
  );
}
