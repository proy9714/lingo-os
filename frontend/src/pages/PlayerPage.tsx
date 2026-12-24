import { BottomSheet } from "../components/BottomSheet";
import { Icon, type IconName } from "../components/Icon";
import { skip as skipAudio, useAudio } from "../state/audio";
import { usePhoneLayout } from "../lib/layout";
import { usePageTitle } from "../state/page";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { api } from "../api/client";
import { useContentItem, useContentMutation, useTranscript } from "../api/hooks";
import type { TranscriptCue } from "../api/types";
import { FuriganaToggle } from "../lib/furigana";
import { AskComputer } from "../components/RequestsPanel";
import { onPhone } from "../sync/remote";
import { TranscribeButton } from "../components/Whisper";
import { BANDS, LaterButton } from "../components/cards";
import { CompletedButton } from "../components/CompletedButton";
import { OpinionButtons } from "../components/OpinionButtons";
import { DifficultyRating } from "../components/DifficultyRating";
import { MediaPlayer, type PlayerControls } from "../components/MediaPlayer";
import { TokenLine } from "../components/TokenLine";
import { Button, Chip, Panel, Skeleton, cx, tapOrClick } from "../components/ui";
import { BackLink, displayTitle } from "../lib/nav";
import { keyIsTaken } from "../lib/keys";
import { useTracker } from "../lib/useTracker";
import { useLookupStore } from "../state/lookup";
import { useShadowTarget } from "../state/shadow";
import { DownloadButton } from "../components/DownloadButton";
import { keepsFiles } from "../sync/episode-files";
import { UpNext } from "../components/UpNext";
import { PlaylistNext } from "../components/Playlists";

const SPEEDS = [0.75, 0.9, 1, 1.25];

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

export function PlayerPage() {
  const { itemId } = useParams({ strict: false }) as { itemId: string };
  const id = Number(itemId);
  const item = useContentItem(id);
  const transcript = useTranscript(id);
  const fetchCaptions = useContentMutation(() => api.fetchCaptions(id));
  // A suggested video without its transcript here yet: fetch its captions (and measure its level) as soon as it's opened.
  const autoFetched = useRef<number | null>(null);
  const needsCaptions =
    item.data?.source === "youtube" &&
    (transcript.isError || transcript.data?.cues.length === 0) &&
    item.data.metadata?.captions !== "none";
  useEffect(() => {
    if (needsCaptions && autoFetched.current !== id && !fetchCaptions.isPending) {
      autoFetched.current = id;
      fetchCaptions.mutate(undefined);
    }
  }, [needsCaptions, id, fetchCaptions]);

  const controls = useRef<PlayerControls | null>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  // an episode already playing in the mini player keeps its speed
  const [rate, setRate] = useState(() => (useAudio.getState().item?.id === id ? useAudio.getState().rate : 1));
  const [pauseEachLine, setPauseEachLine] = useState(false);
  // A–B loop: the stretch between two moments plays again and again
  const [loop, setLoop] = useState<{ a: number; b: number | null } | null>(null);
  // English under each line: YouTube's own captions, or the AI provider's translation
  const [showTranslation, setShowTranslation] = useState(false);
  const translation = useQuery({
    queryKey: ["translation", id],
    queryFn: () => api.translation(id),
    enabled: showTranslation,
    staleTime: Infinity,
    retry: false,
  });
  const resumeAfterLookup = useRef(false);
  const lastAutoPause = useRef(-1);
  const listRef = useRef<HTMLOListElement>(null);
  const lookupOpen = useLookupStore((s) => s.selection !== null);
  const phone = usePhoneLayout();
  // on a phone the transcript is part of the page: it follows the speaker until you scroll it yourself
  const [following, setFollowing] = useState(true);
  const jumped = useRef(false);
  const [lineSeen, setLineSeen] = useState(true);

  const navigate = useNavigate();
  const openClip = useShadowTarget((s) => s.open);
  const openShadowItem = useShadowTarget((s) => s.openItem);
  const shadow = useMutation({
    mutationFn: (cue: TranscriptCue) =>
      api.shadowCreate({ lang: item.data?.language ?? "de", text: cue.text, content_item_id: id, cue_id: cue.id, start_ms: cue.start_ms, end_ms: cue.end_ms }),
    onSuccess: (clip) => {
      controls.current?.pause();
      openClip(clip.id);
      void navigate({ to: "/speak" });
    },
  });
  const cues = transcript.data?.cues ?? [];
  const activeIndex = useMemo(() => {
    let found = -1;
    for (let i = 0; i < cues.length && cues[i].start_ms <= time + 150; i++) found = i;
    return found;
  }, [cues, time]);

  const lang = item.data?.language ?? "de";
  useTracker({
    lang,
    activity: item.data?.type === "podcast_episode" ? "podcast" : item.data?.type === "audio" ? "audio" : "video",
    label: item.data?.type === "audio" ? "Listening" : "Watching",
    contentItemId: item.data ? id : undefined,
    active: Boolean(item.data) && playing,
    background: item.data?.type === "podcast_episode",
    position: () => controls.current?.time(),
    duration: () => controls.current?.duration(),
  });

  // Pause at the end of each line when that mode is on.
  useEffect(() => {
    if (!pauseEachLine || !playing || activeIndex < 0) return;
    const cue = cues[activeIndex];
    if (time >= cue.end_ms - 80 && lastAutoPause.current !== cue.seq) {
      lastAutoPause.current = cue.seq;
      controls.current?.pause();
    }
  }, [time, pauseEachLine, playing, activeIndex, cues]);

  // Replaying one line from the transcript: it plays from its start and pauses at its end.
  const stopAt = useRef<number | null>(null);
  useEffect(() => {
    if (stopAt.current !== null && playing && time >= stopAt.current) {
      stopAt.current = null;
      controls.current?.pause();
    }
  }, [time, playing]);

  // Loop: back to A whenever B is reached.
  useEffect(() => {
    if (loop && loop.b !== null && time >= loop.b) {
      lastAutoPause.current = -1;
      controls.current?.seek(loop.a);
      setTime(loop.a);
    }
  }, [time, loop]);

  // English for each line: the translation lines that overlap it in time.
  const translated = useMemo(() => {
    const lines = translation.data?.cues ?? [];
    if (!showTranslation || !lines.length) return new Map<number, string>();
    const out = new Map<number, string>();
    for (const cue of cues) {
      const parts = lines.filter((t) => {
        const mid = (t.start_ms + t.end_ms) / 2;
        return mid >= cue.start_ms - 200 && mid < cue.end_ms + 200;
      });
      if (parts.length) out.set(cue.seq, parts.map((t) => t.text).join(" "));
    }
    return out;
  }, [translation.data, cues, showTranslation]);

  // Resume after the lookup panel closes, if a word click paused the video.
  useEffect(() => {
    if (!lookupOpen && resumeAfterLookup.current) {
      resumeAfterLookup.current = false;
      controls.current?.play();
    }
  }, [lookupOpen]);

  useEffect(() => {
    if (!phone) return;
    const byHand = (event: Event) => !(event.target as Element).closest?.(".sheet") && setFollowing(false); // (not in a sheet over it)
    window.addEventListener("touchmove", byHand, { passive: true });
    window.addEventListener("wheel", byHand, { passive: true });
    return () => {
      window.removeEventListener("touchmove", byHand);
      window.removeEventListener("wheel", byHand);
    };
  }, [phone]);
  useEffect(() => {
    if (!phone || following || activeIndex < 0) return setLineSeen(true);
    const node = listRef.current?.querySelector(`[data-seq="${cues[activeIndex].seq}"]`);
    if (!node) return;
    const watcher = new IntersectionObserver((seen) => setLineSeen(seen[seen.length - 1].isIntersecting), { rootMargin: `-${Math.round(underTop())}px 0px 0px 0px` });
    watcher.observe(node);
    return () => watcher.disconnect();
  }, [phone, following, activeIndex, cues]);

  // Keep the active line in view.
  useEffect(() => {
    if (activeIndex < 0 || !listRef.current) return;
    if (phone) {
      // opening the page doesn't move it; playing does, and going to a line
      if (!following || lookupOpen || (!playing && !jumped.current)) return;
      jumped.current = false;
      const line = listRef.current.querySelector<HTMLElement>(`[data-seq="${cues[activeIndex].seq}"]`);
      if (!line) return;
      const box = line.getBoundingClientRect();
      const top = underTop();
      if (box.top < top + 8 || box.bottom > window.innerHeight * 0.8) window.scrollBy({ top: box.top - top - 56, behavior: "smooth" });
      return;
    }
    const list = listRef.current;
    const node = list.querySelector<HTMLElement>(`[data-seq="${cues[activeIndex].seq}"]`);
    if (!node) return;
    // only the transcript moves, never the page (scrollIntoView moved both, pulling you back while you read further down)
    const top = node.offsetTop - list.offsetTop;
    if (top < list.scrollTop || top + node.offsetHeight > list.scrollTop + list.clientHeight - 24) {
      list.scrollTo({ top: Math.max(0, top - list.clientHeight / 3), behavior: "smooth" });
    }
  }, [activeIndex, cues, phone, following, playing, lookupOpen]);

  const seekTo = useCallback((ms: number) => {
    lastAutoPause.current = -1;
    jumped.current = true;
    setFollowing(true);
    controls.current?.seek(ms);
    setTime(ms);
  }, []);

  // L: loop the current line (or stop looping)
  const loopLine = useCallback(() => {
    if (loop) {
      setLoop(null);
      return;
    }
    if (activeIndex < 0) return;
    const cue = cues[activeIndex];
    setLoop({ a: cue.start_ms, b: cue.end_ms });
    seekTo(cue.start_ms);
    controls.current?.play();
  }, [loop, activeIndex, cues, seekTo]);

  // A–B button: first press marks A, the second marks B, the third stops
  const abPress = () => {
    if (!loop) setLoop({ a: time, b: null });
    else if (loop.b === null) {
      if (time > loop.a + 300) setLoop({ a: loop.a, b: time });
      else setLoop(null);
    } else setLoop(null);
  };

  const jump = useCallback(
    (delta: number) => {
      const target = cues[Math.max(0, Math.min(cues.length - 1, (activeIndex < 0 ? 0 : activeIndex) + delta))];
      if (target) seekTo(target.start_ms);
    },
    [cues, activeIndex, seekTo],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (keyIsTaken(event) || (event.target as HTMLElement).tagName === "BUTTON") return;
      if (event.key === " ") {
        event.preventDefault();
        if (playing) controls.current?.pause();
        else controls.current?.play();
      } else if (event.key === "ArrowLeft") jump(-1);
      else if (event.key === "ArrowRight") jump(1);
      else if (event.key.toLowerCase() === "r" && activeIndex >= 0) {
        seekTo(cues[activeIndex].start_ms);
        controls.current?.play();
      } else if (event.key.toLowerCase() === "l") loopLine();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [playing, jump, seekTo, activeIndex, cues, loopLine]);

  const [details, setDetails] = useState(false);
  const [upNext, setUpNext] = useState(false); // on a phone, what's next is a long transcript away
  useEffect(() => {
    setDetails(false);
    setUpNext(false);
  }, [id]);
  const [more, setMore] = useState(false);
  usePageTitle(item.data?.type === "podcast_episode" ? "Episode" : item.data?.creator ?? "Video");
  if (item.isPending) return <Skeleton className="h-96 rounded-[20px]" />;
  if (item.isError) return <Panel role="alert">Could not open this video: {item.error.message}</Panel>;
  const data = item.data;
  const startMs = data.position_ref?.startsWith("ms:") && data.progress < 0.9 ? Number(data.position_ref.slice(3)) : undefined;
  const summary = transcript.data?.summary;
  const episode = data.type === "podcast_episode";

  const replay = () => {
    if (activeIndex >= 0) seekTo(cues[activeIndex].start_ms);
    controls.current?.play();
  };
  const header = (
      <header className="flex flex-wrap items-start justify-between gap-3 px-1 pt-1 phone:px-5">
        <div className="min-w-0">
          {data.type === "podcast_episode" ? (
            <BackLink to="/listen" label="Podcasts" className="text-sm text-ink-2 hover:text-ink" />
          ) : (
            <BackLink to="/watch" label="All videos" className="text-sm text-ink-2 hover:text-ink" />
          )}
          <h1 className="mt-1 text-xl leading-snug font-bold md:text-2xl">{displayTitle(data.title)}</h1>
          <p className="mt-1 text-sm text-ink-2">
            {data.creator ?? "Local file"}
            {data.transcript_kind && ` · transcript: ${data.transcript_kind === "auto_caption" ? "YouTube automatic captions" : data.transcript_kind === "manual" ? "uploaded subtitles" : data.transcript_kind === "whisper" ? "made by Whisper on your computer" : "your subtitle file"}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 phone:gap-2.5">
          {summary?.known_share != null && (
            <>
              <Chip tone="accent">≈ {Math.round(summary.known_share * 100)}% known</Chip>
              {data.band && BANDS[data.band] && <Chip>{BANDS[data.band].label} for you</Chip>}
              <Chip>{summary.new_words} likely new</Chip>
              {data.speech_wpm && <Chip>{Math.round(data.speech_wpm)} words/min</Chip>}
            </>
          )}
          {((transcript.data?.cues.length ?? 0) > 0 || (data.type === "podcast_episode" && keepsFiles())) && <DownloadButton item={data} compact />}
          {(transcript.data?.cues.length ?? 0) > 0 && (
            <button
              type="button"
              onClick={() => {
                controls.current?.pause();
                openShadowItem(id);
                void navigate({ to: "/speak" });
              }}
              title="Repeat it after the speaker, line by line, and compare"
              className="min-h-10 rounded-xl border border-white/14 px-3 text-sm font-semibold text-ink-2 transition hover:bg-white/8 hover:text-ink"
            >
              <Icon name="mic" size={18} className="mr-1.5 inline" />Shadow this
            </button>
          )}
          <LaterButton
            id={id}
            title={data.title}
            later={Boolean(data.metadata?.saved_at)}
            kind={data.type === "podcast_episode" ? "podcast" : "video"}
            variant="plain"
          />
          <OpinionButtons id={id} opinion={data.metadata?.opinion} kind={data.type === "podcast_episode" ? "podcast" : "video"} />
          <CompletedButton id={id} kind="video" finished={data.status === "finished"} onDone={() => controls.current?.pause()} />
        </div>
      </header>
  );
  const media = (
          <MediaPlayer
            item={data}
            startMs={startMs}
            onReady={(c) => {
              controls.current = c;
              c.setRate(rate);
            }}
            onTime={setTime}
            onPlaying={setPlaying}
          />
  );
  const rating = (
    <div className="glass rounded-2xl px-3 py-2.5">
      <DifficultyRating itemId={id} value={data.difficulty} kind={episode ? "episode" : "video"} />
      <p className="mt-1.5 text-xs text-ink-3">Your rating tunes how hard your suggested videos and episodes are.</p>
    </div>
  );
  // on a phone it's asked when you've nearly finished; before that it waits under the transcript
  const length = controls.current?.duration() || (data.duration_sec ?? 0) * 1000;
  const nearEnd = length > 0 && time > length * 0.93;
  const options = (
    <>
            <Button
              onClick={() => activeIndex >= 0 && shadow.mutate(cues[activeIndex])}
              disabled={activeIndex < 0 || shadow.isPending}
              title="Practise saying the current line"
            >
              Shadow this line
            </Button>
            {shadow.isError && (
              <p role="alert" className="w-full text-sm text-red-200">
                Couldn't open this line for shadowing: {shadow.error.message}
              </p>
            )}
            <label className="flex items-center gap-2 text-sm text-ink-2">
              Speed
              <select
                value={rate}
                onChange={(e) => {
                  const value = Number(e.target.value);
                  setRate(value);
                  controls.current?.setRate(value);
                }}
                className="min-h-10 rounded-lg border border-white/14 bg-surface px-2 text-ink"
              >
                {SPEEDS.map((s) => (
                  <option key={s} value={s}>
                    {s}×
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              aria-pressed={pauseEachLine}
              onClick={() => setPauseEachLine(!pauseEachLine)}
              className={cx(
                "min-h-10 rounded-xl px-3 text-sm font-semibold",
                pauseEachLine ? "border border-accent/60 bg-accent/15 text-accent" : "border border-white/14 text-ink-2 hover:bg-white/8",
              )}
            >
              Pause after each line
            </button>
            <button
              type="button"
              aria-pressed={Boolean(loop)}
              onClick={abPress}
              title="Repeat a stretch: press at the start (A), then at the end (B); L loops the current line"
              className={cx(
                "min-h-10 rounded-xl px-3 text-sm font-semibold tabular-nums",
                loop ? "border border-accent/60 bg-accent/15 text-accent" : "border border-white/14 text-ink-2 hover:bg-white/8",
              )}
            >
              {!loop ? "A–B loop" : loop.b === null ? `A ${clock(loop.a)} · set B` : `Looping ${clock(loop.a)}–${clock(loop.b)} ✕`}
            </button>
            <button
              type="button"
              aria-pressed={showTranslation}
              onClick={() => setShowTranslation(!showTranslation)}
              title="English under each line"
              className={cx(
                "min-h-10 rounded-xl px-3 text-sm font-semibold",
                showTranslation ? "border border-accent/60 bg-accent/15 text-accent" : "border border-white/14 text-ink-2 hover:bg-white/8",
              )}
            >
              {showTranslation && translation.isFetching ? "Translating…" : "English"}
            </button>
    </>
  );

  return (
    <div className="flex flex-col gap-4">
      {!phone && header}

      {/* on a phone the two columns are one, so the video stays on top past the end of its own */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 phone:flex phone:flex-col xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-3 phone:contents">
          {phone ? (
            // the video stays on top while you scroll through the transcript and what's under it
            // (an episode's cover scrolls away; its buttons stay)
            <div className={episode ? "contents" : "phone-video -mx-4 -mt-2"}>
              {media}
              <div role="toolbar" aria-label="Player controls" className={cx("flex items-center justify-around px-2 pt-1", episode && "phone-video -mx-4")}>
                {cues.length > 0 && <PlayerIcon icon="prev" label="Previous line" onClick={() => jump(-1)} />}
                {episode ? (
                  <PlayerIcon icon="back15" label="Back 15 seconds" onClick={() => skipAudio(-15_000)} />
                ) : (
                  cues.length > 0 && <PlayerIcon icon="replay" label="Replay this line" onClick={replay} />
                )}
                <button
                  type="button"
                  aria-label={playing ? "Pause" : "Play"}
                  onClick={() => (playing ? controls.current?.pause() : controls.current?.play())}
                  className="press grid size-16 place-items-center rounded-full bg-accent text-accent-ink"
                >
                  <Icon name={playing ? "pause" : "playSolid"} size={30} />
                </button>
                {episode && <PlayerIcon icon="ahead15" label="Forward 15 seconds" onClick={() => skipAudio(15_000)} />}
                {cues.length > 0 && <PlayerIcon icon="next" label="Next line" onClick={() => jump(1)} />}
                <PlayerIcon icon="settings" label="Speed, loop and more" onClick={() => setMore(true)} on={rate !== 1 || pauseEachLine || Boolean(loop) || showTranslation} />
              </div>
              <BottomSheet open={more} onClose={() => setMore(false)} label="Player options" title="Player options">
                <div className="flex flex-wrap items-center gap-3 px-5 pt-1">
                  {cues.length > 0 && (
                    <Button
                      disabled={activeIndex < 0}
                      onClick={() => {
                        setMore(false);
                        stopAt.current = cues[activeIndex].end_ms - 40;
                        seekTo(cues[activeIndex].start_ms);
                        controls.current?.play();
                      }}
                    >
                      Play just this line
                    </Button>
                  )}
                  {options}
                </div>
              </BottomSheet>
              <BottomSheet open={details} onClose={() => setDetails(false)} label={episode ? "About this episode" : "About this video"}>
                <div className="flex flex-col gap-4 pb-2 [&_.glass]:px-5">
                  {header}
                  {rating}
                  <Button
                    onClick={() => {
                      setDetails(false);
                      setUpNext(true);
                    }}
                    className="mx-5"
                  >
                    See what's next
                  </Button>
                </div>
              </BottomSheet>
              <BottomSheet open={upNext} onClose={() => setUpNext(false)} label="Up next">
                <div className="flex flex-col gap-5 px-5 pb-2">
                  {nearEnd && !data.difficulty && rating}
                  {data.metadata?.playlists ? <PlaylistNext item={data} /> : null}
                  <UpNext itemId={id} kind={episode ? "podcast" : "video"} />
                </div>
              </BottomSheet>
            </div>
          ) : (
            <>
              {media}
          <div role="toolbar" aria-label="Player controls" className="glass flex flex-wrap items-center gap-2 rounded-2xl p-2">
            <Button variant="primary" onClick={() => (playing ? controls.current?.pause() : controls.current?.play())}>
              {playing ? "Pause" : "Play"}
            </Button>
            <Button onClick={() => jump(-1)} title="Previous line (←)">
              ← Line
            </Button>
            <Button
              onClick={() => {
                if (activeIndex >= 0) seekTo(cues[activeIndex].start_ms);
                controls.current?.play();
              }}
              title="Replay line (R)"
            >
              Replay
            </Button>
            <Button onClick={() => jump(1)} title="Next line (→)">
              Line →
            </Button>
            {options}
            <span className="ml-auto text-xs text-ink-3 tabular-nums">{clock(time)}</span>
          </div>
            </>
          )}
          {phone && (
            <button type="button" onClick={() => setDetails(true)} aria-haspopup="dialog" className="press -my-2 flex min-h-14 items-center gap-3 rounded-2xl px-1 text-left">
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 text-base leading-snug font-semibold">{displayTitle(data.title)}</span>
                <span className="mt-0.5 block truncate text-[13px] text-ink-3">
                  {[
                    data.creator,
                    summary?.known_share != null ? `≈ ${Math.round(summary.known_share * 100)}% known` : null,
                    data.band && BANDS[data.band] ? BANDS[data.band].label : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
              <span className="shrink-0 text-[13px] font-semibold text-accent">Details</span>
            </button>
          )}
          {(!phone || (nearEnd && !data.difficulty)) && rating}
        </div>

        <section aria-labelledby="t-transcript" className="solid flex max-h-[70dvh] min-h-[320px] flex-col rounded-[18px] phone:-mx-4 phone:max-h-none phone:min-h-0 phone:rounded-none phone:bg-transparent">
          <div className="flex items-center justify-between border-b border-white/8 px-4 py-3">
            <h2 id="t-transcript" className="text-[13px] font-semibold tracking-[0.08em] text-ink-2 uppercase">
              Transcript
            </h2>
            {lang === "ja" ? (
              <FuriganaToggle className="rounded-lg px-2 py-1 text-xs font-semibold text-ink-2 transition hover:bg-white/8 hover:text-ink" />
            ) : (
              <span className="text-xs text-ink-3">{tapOrClick()} a word to look it up</span>
            )}
          </div>
          {showTranslation && translation.data && !translation.data.available && (
            <p className="border-b border-white/8 px-4 py-2 text-xs text-ink-3">{translation.data.reason}</p>
          )}
          {showTranslation && translation.isError && (
            <p className="border-b border-white/8 px-4 py-2 text-xs text-red-200">{translation.error.message}</p>
          )}
          {showTranslation && translation.data?.source === "ai" && (
            <p className="border-b border-white/8 px-4 py-2 text-xs text-ink-3">English translated by your AI provider (YouTube has none).</p>
          )}
          {transcript.isPending ? (
            <div className="flex flex-col gap-2 p-4">
              <Skeleton className="h-5" />
              <Skeleton className="h-5 w-4/5" />
            </div>
          ) : cues.length === 0 ? (
            <div className="flex flex-col items-start gap-3 p-4 text-sm text-ink-2">
              <p>No transcript yet.</p>
              {data.source === "youtube" && (
                <Button onClick={() => fetchCaptions.mutate(undefined)} disabled={fetchCaptions.isPending}>
                  {fetchCaptions.isPending ? "Fetching…" : "Fetch YouTube captions"}
                </Button>
              )}
              {fetchCaptions.isError && <p className="text-red-200">{fetchCaptions.error.message}</p>}
              {onPhone() ? <AskComputer itemId={id} what="transcribe" /> : <TranscribeButton itemId={id} />}
            </div>
          ) : (
            <ol ref={listRef} className="flex-1 overflow-y-auto p-2 phone:overflow-visible">
              {cues.map((cue, index) => (
                <CueRow
                  key={cue.id}
                  cue={cue}
                  lang={lang}
                  itemId={id}
                  active={index === activeIndex}
                  phone={phone}
                  translation={translated.get(cue.seq)}
                  onSeek={() => {
                    stopAt.current = null;
                    seekTo(cue.start_ms);
                    controls.current?.play();
                  }}
                  onReplay={() => {
                    stopAt.current = cue.end_ms - 40;
                    seekTo(cue.start_ms);
                    controls.current?.play();
                  }}
                  onWord={() => {
                    if (playing) {
                      resumeAfterLookup.current = true;
                      controls.current?.pause();
                    }
                  }}
                />
              ))}
            </ol>
          )}
        </section>
      </div>
      <p className="px-1 text-xs text-ink-3 phone:hidden">Space play/pause · ← → previous/next line · R replay line · L loop line · ↻ beside a line plays just that line. Watching time counts only while playing.</p>
      {data.metadata?.playlists ? <PlaylistNext key={id} item={data} className="mt-2" /> : null}
      {phone && !nearEnd && cues.length > 0 && rating}
      {phone && !(nearEnd && !playing) && !following && !lineSeen && !lookupOpen && createPortal( // the sliding page would hold it at its own end
        <div className="fixed bottom-[calc(var(--inset-bottom)+1rem)] left-1/2 z-30 w-max -translate-x-1/2">
          <button
            type="button"
            onClick={() => {
              jumped.current = true;
              setFollowing(true);
            }}
            className="press flex min-h-12 items-center gap-2 rounded-full bg-accent px-5 text-sm font-semibold text-accent-ink shadow-lg shadow-black/40"
          >
            <Icon name="sync" size={18} /> Back to the current line
          </button>
        </div>,
        document.body,
      )}
      {phone && nearEnd && !playing && cues.length > 0 && !upNext && !details && !lookupOpen && createPortal(
        <div className="fixed bottom-[calc(var(--inset-bottom)+1rem)] left-1/2 z-30 w-max -translate-x-1/2">
          <button
            type="button"
            onClick={() => setUpNext(true)}
            aria-haspopup="dialog"
            className="press flex min-h-12 items-center gap-2 rounded-full bg-accent px-5 text-sm font-semibold text-accent-ink shadow-lg shadow-black/40"
          >
            <Icon name="playSolid" size={16} /> Up next
          </button>
        </div>,
        document.body,
      )}
      <UpNext itemId={id} kind={data.type === "podcast_episode" ? "podcast" : "video"} className="mt-2" />
    </div>
  );
}

/** How far down what stays on top of the page (the app bar, the video and its buttons) reaches. */
function underTop(): number {
  let edge = 0;
  for (const el of document.querySelectorAll<HTMLElement>(".phone-bar, .phone-video")) {
    if (getComputedStyle(el).position === "sticky") edge += el.offsetHeight;
  }
  return edge;
}

function PlayerIcon({ icon, label, onClick, on = false }: { icon: IconName; label: string; onClick: () => void; on?: boolean }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={onClick} className={cx("press grid size-12 place-items-center rounded-full", on ? "text-accent" : "text-ink-2")}>
      <Icon name={icon} size={24} />
    </button>
  );
}

function CueRow(props: {
  cue: TranscriptCue;
  lang: string;
  itemId: number;
  active: boolean;
  phone: boolean;
  translation?: string;
  onSeek: () => void;
  onReplay: () => void;
  onWord: () => void;
}) {
  const { cue, lang, itemId, active, phone, translation, onSeek, onReplay, onWord } = props;
  if (phone) {
    return (
      // the empty part of a line plays it, as its time does; its words open the lookup
      <li data-seq={cue.seq} onClick={(event) => !(event.target as HTMLElement).closest("[data-line]") && onSeek()} className={cx("flex cursor-pointer gap-1 rounded-xl pr-3", active && "bg-accent/12")}>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onSeek();
          }}
          className={cx("press min-h-12 w-14 shrink-0 self-start rounded-xl text-[13px] tabular-nums", active ? "font-semibold text-accent" : "text-ink-3")}
          aria-label={`Play from ${clock(cue.start_ms)}`}
        >
          {clock(cue.start_ms)}
        </button>
        <p className={cx("min-w-0 self-center py-2.5 text-[17px] leading-[1.65]", active ? "text-ink" : "text-ink-2")}>
          <span data-line>
            <TokenLine lang={lang} text={cue.text} tokens={cue.tokens} sentence={cue.text} locator={`ms:${cue.start_ms}`} contentItemId={itemId} theme="dark" onWordClick={onWord} />
          </span>
          {translation && <span className="mt-0.5 block text-[13px] leading-snug text-ink-3">{translation}</span>}
        </p>
      </li>
    );
  }
  return (
    <li data-seq={cue.seq} className={cx("group flex gap-2 rounded-xl px-2 py-1.5", active && "bg-accent/10")}>
      <div className="flex shrink-0 flex-col items-stretch gap-1">
        <button
          type="button"
          onClick={onSeek}
          className={cx("h-7 rounded-md px-1.5 text-xs tabular-nums", active ? "bg-accent/25 text-accent" : "bg-white/6 text-ink-3 hover:text-ink")}
          aria-label={`Play from ${clock(cue.start_ms)}`}
        >
          {clock(cue.start_ms)}
        </button>
        <button
          type="button"
          onClick={onReplay}
          title="Play just this line"
          aria-label={`Play just the line at ${clock(cue.start_ms)}`}
          className="h-6 rounded-md text-xs text-ink-3 opacity-60 hover:bg-white/8 hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
        >
          ↻
        </button>
      </div>
      <p className={cx("text-[16px] leading-relaxed", active ? "text-ink" : "text-ink-2")}>
        <TokenLine
          lang={lang}
          text={cue.text}
          tokens={cue.tokens}
          sentence={cue.text}
          locator={`ms:${cue.start_ms}`}
          contentItemId={itemId}
          theme="dark"
          onWordClick={onWord}
        />
        {translation && <span className="mt-0.5 block text-[13px] leading-snug text-ink-3">{translation}</span>}
      </p>
    </li>
  );
}
