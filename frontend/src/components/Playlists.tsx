import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";

import { api } from "../api/client";
import { useSavePlaylist, useSavedPlaylists } from "../api/hooks";
import type { ContentItem, PlaylistListName, PlaylistSummary, SavedPlaylist } from "../api/types";
import { displayTitle } from "../lib/nav";
import { useUi } from "../state/ui";
import { BANDS, LevelChip } from "./cards";
import { Icon } from "./Icon";
import { Panel, Skeleton, Thumb, cx } from "./ui";

const PLAYLIST_ID = /^(?:PL|OLAK5uy_|UU|UL|FL|EL|OL)[A-Za-z0-9_-]{10,64}$/;

/** The playlist in a YouTube link (…/playlist?list=PL…, or a video link with &list=PL…); mixes (RD…) aren't playlists. */
export function playlistIdFrom(text: string): string | null {
  const value = text.trim();
  if (!/youtu\.?be|^PL|^OLAK5uy_/.test(value)) return null;
  const id = /[?&]list=([A-Za-z0-9_-]+)/.exec(value)?.[1] ?? value;
  return PLAYLIST_ID.test(id) ? id : null;
}

/** A link to a YouTube channel (youtube.com/@name, /channel/UC…, /c/…, /user/…), or just @name. */
export const isChannelLink = (text: string) =>
  /^(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:channel\/UC[\w-]{22}|@[^/?#\s]+|(?:c|user)\/[^/?#\s]+)|^@[\p{L}\p{N}._-]{2,60}$/iu.test(text.trim());

/** The playlist YouTube keeps of a channel's videos: that channel, opened as a list. */
export const isChannelList = (playlistId: string) => /^UU(LF)?[\w-]{22}$/.test(playlistId);

export const playlistThumb = (videoId: string | null, size: "mq" | "hq" = "mq") =>
  videoId ? `https://i.ytimg.com/vi/${videoId}/${size}default.jpg` : null;

/** A playlist's picture: its first video, with the edges of the next ones behind it and its size in the corner. */
export function PlaylistPicture({
  videoId,
  count,
  size = "mq",
  className,
}: {
  videoId: string | null;
  count: number | null;
  size?: "mq" | "hq";
  className?: string;
}) {
  const picture = playlistThumb(videoId, size);
  return (
    <div className={cx("relative pt-2", className)}>
      <div aria-hidden="true" className="absolute inset-x-[10%] top-0 h-3 rounded-t-lg bg-white/14" />
      <div aria-hidden="true" className="absolute inset-x-[5%] top-1 h-3 rounded-t-lg bg-white/22" />
      <div className="relative aspect-video overflow-hidden rounded-xl bg-black/40">
        <Thumb
          src={picture}
          referrerPolicy="no-referrer"
          className="h-full w-full object-cover"
          fallback={
            <span className="grid size-full place-items-center text-ink-3">
              <Icon name="playlist" size={28} />
            </span>
          }
        />
        <span className="absolute inset-y-0 right-0 flex w-[34%] flex-col items-center justify-center gap-1 bg-black/70 text-xs font-semibold text-white backdrop-blur-sm">
          <Icon name="playlist" size={20} />
          {count ? `${count} video${count === 1 ? "" : "s"}` : "Playlist"}
        </span>
      </div>
    </div>
  );
}

/** The two lists a whole playlist can be saved to. */
export const PLAYLIST_LISTS: Record<PlaylistListName, { name: string; icon: "bookmark" | "heart" }> = {
  later: { name: "Watch later", icon: "bookmark" },
  favourites: { name: "Favourites", icon: "heart" },
};

/** Save a whole playlist to Watch later or to Favourites, or take it off that list (with Undo). */
export function SavePlaylistButton({
  lang,
  playlistId,
  title,
  saved,
  list = "later",
  variant = "labelled",
  className,
}: {
  lang: string;
  playlistId: string;
  title: string;
  /** on this list now */
  saved: boolean;
  list?: PlaylistListName;
  variant?: "labelled" | "icon";
  className?: string;
}) {
  const save = useSavePlaylist(lang);
  const showToast = useUi((s) => s.showToast);
  const { name, icon } = PLAYLIST_LISTS[list];
  const favourite = list === "favourites";
  const toggle = (value: boolean, undo = true) =>
    save.mutate(
      { id: playlistId, saved: value, list },
      {
        onSuccess: (result) => {
          const shown = displayTitle(result.title ?? title);
          const others = result.lists.filter((l) => l !== list).map((l) => PLAYLIST_LISTS[l].name);
          showToast(
            value
              ? `Saved “${shown}” to ${name}: ${result.summary?.videos ?? result.entries?.length ?? 0} videos, in order.`
              : `Removed “${displayTitle(title)}” from ${name}${others.length ? `; it stays in ${others.join(" and ")}` : ""}.`,
            undo ? { label: "Undo", run: () => toggle(!value, false) } : undefined,
          );
        },
        onError: (error) => showToast(`Couldn't ${value ? "save" : "remove"} the playlist: ${error.message}`),
      },
    );
  const busy = save.isPending;
  const label = busy
    ? saved
      ? "Removing…"
      : "Saving the playlist…"
    : favourite
      ? saved
        ? "In Favourites"
        : "Add to Favourites"
      : saved
        ? "Saved to Watch later"
        : "Save playlist to Watch later";
  const hint = favourite
    ? saved
      ? "A favourite: press to take the whole playlist off Favourites"
      : "Keep every video of this playlist in Favourites, in order"
    : saved
      ? "Saved: press to take the whole playlist off Watch later"
      : "Save every video of this playlist to Watch later, in order";
  return (
    <button
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        toggle(!saved);
      }}
      disabled={busy}
      aria-pressed={saved}
      aria-busy={busy}
      aria-label={variant === "icon" ? `${saved ? "Remove from" : "Save to"} ${name}: the playlist ${title}` : undefined}
      title={hint}
      className={cx(
        "z-10 flex items-center justify-center gap-1.5 transition disabled:opacity-70",
        variant === "labelled"
          ? cx(
              "min-h-11 rounded-xl px-4 text-sm font-semibold",
              favourite
                ? saved
                  ? "bg-rose-400/15 text-rose-200 hover:bg-rose-400/25"
                  : "bg-white/10 text-ink hover:bg-white/16"
                : saved
                  ? "bg-accent/18 text-accent hover:bg-accent/26"
                  : "bg-accent text-accent-ink hover:brightness-110",
            )
          : cx(
              "size-9 rounded-full bg-black/55 backdrop-blur-md hover:bg-black/70",
              // one colour each, so none overrides another
              !saved ? "text-white/90 hover:text-white" : favourite ? "text-rose-300 hover:text-rose-200" : "text-accent",
            ),
        className,
      )}
    >
      {busy ? (
        <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
      ) : (
        <Icon name={icon} size={variant === "icon" ? 15 : 16} className={saved ? "fill-current" : undefined} />
      )}
      {variant === "labelled" && label}
    </button>
  );
}

/** The band most of the checked videos are in, with the average share of known words. */
export function PlaylistLevel({ summary, className }: { summary: PlaylistSummary; className?: string }) {
  const band = Object.entries(summary.bands).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  if (!summary.measured || (!band && summary.coverage === null)) return null;
  return (
    <span className={cx("inline-flex items-center gap-1.5", className)} title={`${band ? BANDS[band]?.hint ?? "" : ""} From the ${summary.measured} videos checked so far.`}>
      <LevelChip band={band} coverage={summary.coverage} />
      <span className="text-[11px] text-ink-3">from {summary.measured} checked</span>
    </span>
  );
}

/** The playlists on one list (at the top of Watch later, or Favourites): one row each, with how far you've got and
 * what's next. */
export function SavedPlaylists({ lang, list }: { lang: string; list: PlaylistListName }) {
  const saved = useSavedPlaylists(lang, list);
  const playlists = saved.data?.playlists ?? [];
  if (!playlists.length) return null;
  return (
    <section aria-labelledby={`t-playlists-${list}`} className="flex flex-col gap-2">
      <h2 id={`t-playlists-${list}`} className="flex items-center gap-2 px-1 text-[13px] font-semibold tracking-[0.08em] text-ink-2 uppercase">
        <Icon name="playlist" size={16} /> {list === "favourites" ? "Favourite playlists" : "Playlists"} · {playlists.length}
      </h2>
      <ul className="flex flex-col gap-2">
        {playlists.map((p) => (
          <SavedPlaylistRow key={p.playlist_id} lang={lang} playlist={p} />
        ))}
      </ul>
    </section>
  );
}

/** The Favourites tab of Watch: whole playlists you keep, each with how far you've got. */
export function FavouritePlaylists({ lang }: { lang: string }) {
  const saved = useSavedPlaylists(lang, "favourites");
  if (saved.isPending) return <Skeleton className="h-48 rounded-[20px]" />;
  if (saved.isError && !saved.data) return <Panel role="alert">Could not load your favourites: {saved.error.message}</Panel>;
  if (!saved.data?.playlists.length) {
    return (
      <Panel>
        <p className="flex items-center gap-2 text-sm text-ink-2">
          <Icon name="heart" size={16} /> No favourite playlists yet. Search for a playlist above (or paste its link) and press the heart to
          keep all of it here, in order.
        </p>
      </Panel>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="px-1 text-sm text-ink-3">
        Whole playlists you keep, newest first. Unlike Watch later, they stay here once you've watched them; their videos open
        without the network.
      </p>
      <SavedPlaylists lang={lang} list="favourites" />
    </div>
  );
}

function SavedPlaylistRow({ lang, playlist }: { lang: string; playlist: SavedPlaylist }) {
  const { summary } = playlist;
  const done = summary.videos > 0 && summary.watched >= summary.videos;
  const share = summary.videos ? summary.watched / summary.videos : 0;
  return (
    <li className="anim-in group relative flex flex-wrap items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.04] p-2 transition hover:border-white/16 hover:bg-white/[0.07] sm:flex-nowrap">
      <Link to="/watch/playlist/$playlistId" params={{ playlistId: playlist.playlist_id }} className="w-[128px] shrink-0" tabIndex={-1} aria-hidden="true">
        <PlaylistPicture videoId={summary.next?.video_id ?? playlist.thumbnail_video} count={summary.videos} />
      </Link>
      <div className="min-w-0 flex-1">
        <Link
          to="/watch/playlist/$playlistId"
          params={{ playlistId: playlist.playlist_id }}
          className="line-clamp-2 text-sm leading-snug font-semibold hover:text-accent"
        >
          {displayTitle(playlist.title)}
        </Link>
        <p className="mt-0.5 truncate text-xs text-ink-3">
          {[playlist.channel, `${summary.watched} of ${summary.videos} watched`].filter(Boolean).join(" · ")}
        </p>
        <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/10" aria-hidden="true">
          <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round(share * 100)}%` }} />
        </div>
        <PlaylistLevel summary={summary} className="mt-1.5" />
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {summary.next && !done && (
          <Link
            to="/watch/$itemId"
            params={{ itemId: String(summary.next.id) }}
            title={`#${summary.next.index}: ${summary.next.title}`}
            className="flex min-h-10 items-center gap-1.5 rounded-xl bg-white/8 px-3 text-sm font-semibold transition hover:bg-accent hover:text-accent-ink"
          >
            <Icon name="playSolid" size={18} className="inline" /> {summary.watched > 0 || summary.next.progress > 0.02 ? "Continue" : "Play"}
          </Link>
        )}
        {done && <span className="rounded-full bg-emerald-400/15 px-2.5 py-1 text-xs font-semibold text-good">All watched</span>}
        {(["favourites", "later"] as const).map((l) => (
          <SavePlaylistButton
            key={l}
            lang={lang}
            playlistId={playlist.playlist_id}
            title={playlist.title}
            saved={playlist.lists.includes(l)}
            list={l}
            variant="icon"
            className="bg-white/6"
          />
        ))}
      </div>
    </li>
  );
}

/** Open a playlist video: one already in the app opens at once, another is added first (its captions fetched). */
export function useOpenVideo(lang: string) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { itemId: number | null; videoId: string }) =>
      v.itemId !== null ? Promise.resolve({ id: v.itemId }) : api.addYouTube(lang, `https://www.youtube.com/watch?v=${v.videoId}`),
    onSuccess: (item, v) => {
      if (v.itemId === null) void qc.invalidateQueries({ queryKey: ["playlist"] });
      void navigate({ to: "/watch/$itemId", params: { itemId: String(item.id) } });
    },
  });
}

/** Beside a video of a saved playlist: the one after it in the playlist, so you can go through it in order. */
export function PlaylistNext({ item, className }: { item: ContentItem; className?: string }) {
  const places = (item.metadata?.playlists ?? null) as Record<string, number> | null;
  const [playlistId, index] = places ? (Object.entries(places)[0] ?? [null, null]) : [null, null];
  const next = useQuery({
    queryKey: ["playlist", item.language, playlistId, "after", index],
    queryFn: () => api.playlist(item.language, playlistId as string, 0, { after: index as number, limit: 1 }),
    enabled: Boolean(playlistId) && typeof index === "number",
    staleTime: 60_000,
  });
  const open = useOpenVideo(item.language);
  if (!playlistId || !next.data) return null;
  const page = next.data;
  const entry = page.entries[0];
  return (
    <section aria-label="Next in this playlist" className={cx("flex flex-col gap-2 rounded-2xl border border-white/10 bg-white/[0.035] p-3", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
        <p className="text-[13px] font-semibold tracking-[0.08em] text-ink-2 uppercase">
          {entry ? "Next in this playlist" : "End of the playlist"}
        </p>
        <Link
          to="/watch/playlist/$playlistId"
          params={{ playlistId }}
          className="min-w-0 truncate text-xs text-ink-3 hover:text-accent"
        >
          <Icon name="playlist" size={13} className="mr-1 inline align-[-2px]" />
          {displayTitle(page.title)} · {index} of {page.summary?.videos ?? page.count ?? "?"}
        </Link>
      </div>
      {entry ? (
        <button
          type="button"
          disabled={open.isPending}
          onClick={() => open.mutate({ itemId: entry.item?.id ?? null, videoId: entry.video_id })}
          className="flex items-center gap-3 rounded-xl p-1 text-left transition hover:bg-white/[0.06] disabled:opacity-60"
        >
          <span className="relative aspect-video w-[128px] shrink-0 overflow-hidden rounded-lg bg-black/40">
            <Thumb
              src={playlistThumb(entry.video_id)}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
              fallback={
                <span className="grid size-full place-items-center text-ink-3">
                  <Icon name="play" size={20} />
                </span>
              }
            />
            {entry.duration_sec && (
              <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[11px] font-semibold">{Math.round(entry.duration_sec / 60)} min</span>
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="line-clamp-2 text-sm leading-snug font-semibold">
              <span className="text-ink-3">#{entry.index} </span>
              {displayTitle(entry.title)}
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-1.5">
              {entry.item && <LevelChip band={entry.item.band} coverage={entry.item.coverage} estimated={entry.item.estimated} />}
              {open.isPending && <span className="text-xs text-ink-3">Opening…</span>}
              {open.isError && <span className="text-xs text-red-200">{open.error.message}</span>}
            </span>
          </span>
        </button>
      ) : (
        <p className="px-1 text-sm text-ink-2">That was the last video of “{displayTitle(page.title)}”.</p>
      )}
    </section>
  );
}
