// Shows to try: a few podcasts you don't follow yet, at your level, each with an episode to start with. They're looked
// for every few days (not on mobile data), and kept in between.
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { api } from "../api/client";
import { usePodcastMutation } from "../api/hooks";
import type { ShowToTry, ShowsToTryState } from "../api/types";
import { displayTitle } from "../lib/nav";
import * as audioPlayer from "../state/audio";
import { useUi } from "../state/ui";
import { BANDS } from "./cards";
import { Icon } from "./Icon";
import { Button, Skeleton, Thumb, cx } from "./ui";

const keyOf = (lang: string) => ["podcast-suggestions", lang];

/** Follow a show; its newest episodes are then measured in the background, which may take a minute. */
export function useFollowShow(lang: string) {
  const qc = useQueryClient();
  return usePodcastMutation(async (url: string) => {
    const show = await api.podcastSubscribe(lang, url);
    void qc.invalidateQueries({ queryKey: keyOf(lang) });
    void api.podcastRefresh(lang, false, true).then((r) => r.measured && refreshEpisodes(qc)).catch(() => undefined);
    return show;
  });
}

const refreshEpisodes = (qc: QueryClient) => {
  for (const key of [["podcast-episodes"], ["feed"], ["recommend"]]) void qc.invalidateQueries({ queryKey: key });
};

export function ShowsToTry({ lang }: { lang: string }) {
  const qc = useQueryClient();
  const state = useQuery({ queryKey: keyOf(lang), queryFn: () => api.podcastSuggestions(lang), enabled: Boolean(lang), retry: false });
  const put = (now: ShowsToTryState) => qc.setQueryData(keyOf(lang), now);
  const find = useMutation({ mutationFn: (force: boolean) => api.podcastFindSuggestions(lang, force), onSuccess: put });
  const asked = useRef<string | null>(null);
  const due = state.data?.due && !state.data.waiting_for_wifi;
  useEffect(() => {
    if (!due || asked.current === lang) return;
    asked.current = lang;
    find.mutate(false);
  }, [due, lang, find]);

  if (!lang || state.isError || !state.data) return null; // an extra: the page does without it
  const shows = state.data.shows;
  const looking = find.isPending;
  return (
    <section aria-labelledby="t-shows-to-try" className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3 px-1">
        <h2 id="t-shows-to-try" className="text-base font-bold">Shows to try</h2>
        <button
          type="button"
          onClick={() => find.mutate(true)}
          disabled={looking}
          className="min-h-11 rounded-full px-3 text-sm font-semibold text-accent disabled:opacity-60 phone:min-h-12"
        >
          {looking ? "Looking…" : shows.length ? "Others" : "Look now"}
        </button>
      </div>
      {find.isError && (find.variables || !shows.length) && <p role="alert" className="px-1 text-sm text-warn">{find.error.message}</p>}
      {shows.length > 0 ? (
        <ul className="-mx-1 flex snap-x gap-4 overflow-x-auto px-1 pb-1 phone:-mx-4 phone:scroll-px-4 phone:gap-3 phone:px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {shows.map((show) => (
            <TryCard key={show.feed_url} show={show} lang={lang} onChange={put} />
          ))}
        </ul>
      ) : looking ? (
        <div className="flex gap-3 overflow-hidden" aria-label="Looking for shows">
          {[0, 1, 2].map((n) => <Skeleton key={n} className="h-60 w-64 shrink-0 rounded-2xl" />)}
        </div>
      ) : (
        !find.isError && (
          <p className="px-1 text-sm text-ink-3">
            {state.data.waiting_for_wifi ? "New shows are looked for on Wi-Fi. Press Look now to use mobile data." : "No new shows at your level right now."}
          </p>
        )
      )}
    </section>
  );
}

/** What is known of its level: measured from an episode, named by the show, or nothing (and then nothing is said). */
function ShowLevel({ level }: { level: ShowToTry["level"] }) {
  const band = level?.band ? BANDS[level.band] : null;
  if (!level || (!band && !level.named)) return null;
  return (
    <span
      title={level.basis === "measured" ? "Estimated from one of its episodes" : "The level the show names itself"}
      className={cx("w-fit rounded-full px-2 py-0.5 text-[11px] font-semibold", band?.tone ?? "bg-white/12 text-ink-2")}
    >
      {[band && `≈ ${band.label}`, level.named && `made for ${level.named}`].filter(Boolean).join(" · ")}
    </span>
  );
}

function TryCard({ show, lang, onChange }: { show: ShowToTry; lang: string; onChange: (state: ShowsToTryState) => void }) {
  const follow = useFollowShow(lang);
  const showToast = useUi((s) => s.showToast);
  const navigate = useNavigate();
  const play = useMutation({
    mutationFn: () => api.podcastTry(lang, show.feed_url, show.episode.guid),
    onSuccess: (item) => {
      void audioPlayer.load(item, { autoplay: true });
      void navigate({ to: "/listen/$itemId", params: { itemId: String(item.id) } });
    },
  });
  const dismiss = useMutation({
    mutationFn: (dismissed: boolean) => api.podcastDismiss(lang, show.feed_url, dismissed),
    onSuccess: onChange,
  });
  const minutes = show.episode.duration_sec ? `${Math.round(show.episode.duration_sec / 60)} min` : null;
  const problem = play.error ?? follow.error ?? dismiss.error;
  return (
    <li className="glass flex w-72 max-w-[80vw] shrink-0 snap-start flex-col gap-3 rounded-2xl p-3">
      <div className="flex gap-3">
        <Thumb
          src={show.image}
          alt=""
          loading="lazy"
          className="size-16 shrink-0 rounded-xl object-cover"
          fallback={<div className="grid size-16 shrink-0 place-items-center rounded-xl bg-white/8 text-ink-3"><Icon name="headphones" size={24} /></div>}
        />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-sm leading-snug font-semibold">{show.title}</p>
          <p className="mt-0.5 truncate text-xs text-ink-3">{[show.audience === "learner" ? "For learners" : "For native speakers", show.genre].filter(Boolean).join(" · ")}</p>
        </div>
        <button
          type="button"
          onClick={() =>
            // (on the promise, not mutate()'s callbacks: the card is gone by then)
            void dismiss.mutateAsync(true).then(() =>
              showToast("You won't see this show here again", { label: "Undo", run: () => void api.podcastDismiss(lang, show.feed_url, false).then(onChange).catch(() => undefined) }),
            ).catch(() => undefined)}
          disabled={dismiss.isPending}
          aria-label={`${show.title} isn't for me`}
          title="Not for me"
          className="-mt-1 -mr-1 grid size-11 shrink-0 place-items-center rounded-full text-ink-3 hover:bg-white/8 hover:text-ink phone:size-12"
        >
          <Icon name="close" size={18} />
        </button>
      </div>
      <ShowLevel level={show.level} />
      <button
        type="button"
        onClick={() => play.mutate()}
        disabled={play.isPending}
        className="flex min-h-12 items-center gap-3 rounded-xl bg-white/6 px-3 py-2 text-left hover:bg-white/10 disabled:opacity-60"
      >
        <Icon name="playSolid" size={20} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1">
          <span className="line-clamp-2 text-[13px] leading-snug font-medium">{displayTitle(show.episode.title)}</span>
          {(play.isPending || minutes) && <span className="text-xs text-ink-3">{play.isPending ? "Opening…" : minutes}</span>}
        </span>
      </button>
      {problem && <p role="alert" className="text-xs text-warn">{problem.message}</p>}
      <Button className="mt-auto" disabled={follow.isPending || follow.isSuccess} onClick={() => follow.mutate(show.feed_url)}>
        {follow.isSuccess ? "Following" : follow.isPending ? "Following…" : "Follow"}
      </Button>
    </li>
  );
}
