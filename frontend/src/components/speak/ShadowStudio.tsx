import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, attemptAudio, usesLocalCopy } from "../../api/client";
import { useContentItem, useShadowClip, useShadowClips, useShadowItemProgress, useShadowSources, useTranscript } from "../../api/hooks";
import type { ShadowAttempt, ShadowClip, ShadowLineProgress, ShadowSource, ShadowText, SpeechTiming } from "../../api/types";
import { formatDay, localDayOf } from "../../lib/format";
import { measure } from "../../lib/recording";
import { canSpeak, speak, stopSpeaking, useRecorder, useSpeechInput } from "../../lib/speech";
import { useEngagement } from "../../lib/useEngagement";
import { useTracker } from "../../lib/useTracker";
import { isNativeApp } from "../../sync/remote";
import { useMediaUrl } from "../../sync/useSync";
import { MediaPlayer, type PlayerControls } from "../MediaPlayer";
import { BANDS } from "../cards";
import { Icon } from "../Icon";
import { LoadError, Button, Chip, Panel, PanelTitle, ProgressBar, Skeleton, cx } from "../ui";

const SPEEDS = [0.5, 0.75, 0.9, 1];

type StudioProps = { lang: string; initialClip: number | null; initialItem?: number | null };

/** What is being shadowed line by line: a video or episode, or a text read aloud by the voice. */
type Media = "pick" | { item: number } | { text: number };

/** Android gives the microphone to one at a time: there, recording yourself and checking your words are two goes. */
const inTurns = isNativeApp;
const RECORD_MS = 60_000; // the longest recording on a phone

export function ShadowStudio({ lang, initialClip, initialItem = null }: StudioProps) {
  const clips = useShadowClips(lang);
  const [selected, setSelected] = useState<number | null>(initialClip);
  // a whole video, episode or text, line by line: "pick" shows the list to choose from
  const [media, setMedia] = useState<Media | null>(initialItem === null ? null : { item: initialItem });
  const [draft, setDraft] = useState("");
  const qc = useQueryClient();
  const create = useMutation({
    mutationFn: (text: string) => api.shadowCreate({ lang, text }),
    onSuccess: (clip) => {
      setDraft("");
      setSelected(clip.id);
      void qc.invalidateQueries({ queryKey: ["shadow-clips"] });
    },
  });

  useEffect(() => {
    if (initialClip !== null) setSelected(initialClip);
  }, [initialClip]);
  useEffect(() => {
    if (selected === null && media === null && clips.data && clips.data.length > 0) setSelected(clips.data[0].id);
  }, [clips.data, selected, media]);

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
      <Panel aria-labelledby="t-clips" className="p-4">
        <button
          type="button"
          onClick={() => setMedia("pick")}
          aria-pressed={media !== null}
          className={cx(
            "mb-4 flex w-full items-center gap-3 rounded-xl border px-3 py-3 text-left transition",
            media !== null ? "border-accent/60 bg-accent/12" : "border-white/12 bg-white/[0.04] hover:bg-white/8",
          )}
        >
          <span className="grid size-9 shrink-0 place-items-center rounded-full bg-accent text-accent-ink">
            <Icon name="mic" size={18} />
          </span>
          <span className="min-w-0">
            <span className="block text-sm font-semibold">Shadow a video, podcast{usesLocalCopy() ? " or text" : ""}</span>
            <span className="block text-xs text-ink-3">Pick one, then repeat it line by line</span>
          </span>
        </button>
        <PanelTitle id="t-clips">Your clips</PanelTitle>
        <p className="mb-3 text-xs leading-relaxed text-ink-3">
          Make a clip from any line in the video player (<strong className="text-ink-2">Shadow this line</strong>), or type a
          sentence below to practise it with a native voice.
        </p>
        <form
          className="mb-3 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (draft.trim()) create.mutate(draft.trim());
          }}
        >
          <input
            lang={lang}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="A sentence to practise…"
            aria-label="A sentence to practise"
            className="min-h-12 min-w-0 flex-1 rounded-xl border border-white/14 bg-surface px-3 text-base text-ink placeholder:text-ink-3"
          />
          <Button type="submit" disabled={!draft.trim() || create.isPending}>
            Add
          </Button>
        </form>
        {create.isError && (
          <p role="alert" className="mb-3 text-sm text-red-200">
            {create.error.message}
          </p>
        )}
        {clips.isPending ? (
          <Skeleton className="h-32" />
        ) : !clips.data ? (
          <p role="alert" className="text-sm text-warn">
            Your clips couldn't be loaded: {clips.error?.message ?? "no answer"}
          </p>
        ) : clips.data.length === 0 ? (
          <p className="text-sm text-ink-3">No clips yet.</p>
        ) : (
          <ul className="flex max-h-[60vh] flex-col gap-1.5 overflow-y-auto">
            {clips.data.map((clip) => (
              <li key={clip.id}>
                <button
                  type="button"
                  onClick={() => {
                    setMedia(null);
                    setSelected(clip.id);
                  }}
                  aria-current={media === null && selected === clip.id}
                  className={cx(
                    "min-h-12 w-full rounded-xl px-3 py-2 text-left transition",
                    media === null && selected === clip.id ? "bg-accent/15" : "well hover:bg-white/10",
                  )}
                >
                  <div lang={lang} className="line-clamp-2 text-sm">
                    {clip.favorite && <Icon name="starSolid" size={14} className="mr-1 inline text-accent" />}
                    {clip.text}
                  </div>
                  <div className="mt-0.5 text-[11px] text-ink-3">
                    {clip.item_title ? clip.item_title.slice(0, 40) : "native voice"} · {clip.practice_count}×
                    {clip.best !== null && ` · best ${Math.round(clip.best * 100)}%`}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
        {usesLocalCopy() && <RecordingRoom />}
      </Panel>
      {media === "pick" ? (
        <ShadowPicker lang={lang} onPick={setMedia} onCancel={() => setMedia(null)} />
      ) : media !== null ? (
        "item" in media ? (
          <ShadowSession key={media.item} lang={lang} itemId={media.item} onChoose={() => setMedia("pick")} />
        ) : (
          <TextSession key={`text-${media.text}`} lang={lang} itemId={media.text} onChoose={() => setMedia("pick")} />
        )
      ) : selected !== null ? (
        <Studio key={selected} lang={lang} clipId={selected} onDeleted={() => setSelected(null)} />
      ) : (
        <div />
      )}
    </div>
  );
}

function Studio({ lang, clipId, onDeleted }: { lang: string; clipId: number; onDeleted: () => void }) {
  const found = useShadowClip(clipId);
  const clip = found.data;
  const qc = useQueryClient();
  const engaged = useEngagement(120_000);
  useTracker({ lang, activity: "shadowing", label: "Shadowing", active: Boolean(clip) && engaged });

  const favorite = useMutation({
    mutationFn: (value: boolean) => api.shadowFavorite(clipId, value),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["shadow-clip", clipId] });
      void qc.invalidateQueries({ queryKey: ["shadow-clips"] });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.shadowDelete(clipId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["shadow-clips"] });
      onDeleted();
    },
  });

  if (found.isError && !clip) {
    return (
      <Panel>
        <LoadError what="this clip" error={found.error} onRetry={() => void found.refetch()} />
      </Panel>
    );
  }
  if (!clip) return <Skeleton className="h-96 rounded-[20px]" />;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Panel className="glass-strong">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <p lang={lang} className="text-xl leading-relaxed font-semibold md:text-2xl">
            {clip.text}
          </p>
          <div className="flex gap-1">
            <Button variant="ghost" aria-label="Favourite" aria-pressed={clip.favorite} onClick={() => favorite.mutate(!clip.favorite)}>
              <Icon name={clip.favorite ? "starSolid" : "star"} size={22} />
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                if (window.confirm("Delete this clip and its recordings? This can't be undone.")) remove.mutate();
              }}
            >
              Delete
            </Button>
          </div>
        </div>
        {clip.item_title && <p className="mt-1 text-xs text-ink-3">From “{clip.item_title}”</p>}
      </Panel>
      <Practice lang={lang} clip={clip} />
      <Attempts lang={lang} clipId={clipId} attempts={clip.attempts ?? []} />
    </div>
  );
}

/** Listen (once or in a loop with a pause for your turn), then record yourself. */
function Practice({ lang, clip, resolveClipId }: { lang: string; clip: ShadowClip; resolveClipId?: () => Promise<number> }) {
  const media = useContentItem(clip.content_item_id ?? 0);
  const useMedia = clip.reference_kind === "media" && clip.content_item_id !== null;
  const controls = useRef<PlayerControls | null>(null);
  const [speed, setSpeed] = useState(0.9);
  const [loop, setLoop] = useState(false);
  const [phase, setPhase] = useState<"idle" | "listening" | "your-turn">("idle");
  const loopRef = useRef(loop);
  const phaseRef = useRef(phase);
  const timer = useRef<number | null>(null);
  loopRef.current = loop;
  phaseRef.current = phase;

  const recorder = useRecorder();
  const voice = useSpeechInput(lang);
  const qc = useQueryClient();
  const [last, setLast] = useState<ShadowAttempt | null>(null);
  const [lastBlob, setLastBlob] = useState<Blob | null>(null);
  const [lastTiming, setLastTiming] = useState<SpeechTiming | null>(null);
  const own = useRef<HTMLAudioElement>(null); // your recording's player
  const ownUrl = useMemo(() => (lastBlob ? URL.createObjectURL(lastBlob) : null), [lastBlob]);
  useEffect(() => () => void (ownUrl && URL.revokeObjectURL(ownUrl)), [ownUrl]);
  const both = useRef(false); // after the speaker, your recording plays
  const lineKey = `${clip.start_ms}:${clip.text}`;
  const shownLine = useRef(lineKey);
  const upload = useMutation({
    mutationFn: async (v: { line: string; blob: Blob | null; durationMs: number; heard: string }) => {
      const timing = v.blob ? await measure(v.blob) : null;
      const id = resolveClipId ? await resolveClipId() : clip.id;
      return {
        id, timing, line: v.line,
        attempt: v.blob ? await api.shadowAttempt(id, v.blob, v.durationMs, v.heard, timing) : await api.shadowHeard(id, v.heard, v.durationMs),
        recorded: v.blob !== null,
      };
    },
    onSuccess: ({ id, attempt, timing, line, recorded }) => {
      if (line === shownLine.current) {
        if (recorded) setLastTiming(timing);
        if (!recorded || !inTurns()) setLast(attempt);
      }
      for (const key of [["shadow-clip", id], ["shadow-clips"], ["shadow-item"], ["shadow-sources"], ["shadow-texts"], ["shadow-room"]]) void qc.invalidateQueries({ queryKey: key });
    },
  });

  const clipMs = Math.max(800, clip.end_ms - clip.start_ms);
  const clearTimer = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  };

  const listen = useCallback(() => {
    clearTimer();
    setPhase("listening");
    if (useMedia && controls.current) {
      controls.current.setRate(speed);
      controls.current.seek(clip.start_ms);
      controls.current.play();
      // If the browser blocks playback, don't stay in "listen" forever.
      timer.current = window.setTimeout(() => {
        if (phaseRef.current === "listening") {
          controls.current?.pause();
          afterListening();
        }
      }, clipMs / speed + 4000);
    } else {
      speak(clip.text, lang, speed, () => afterListening());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useMedia, speed, clip, lang]);

  // In loop mode: your turn lasts about as long as the line (a little longer at slow speeds), then it plays again.
  const afterListening = useCallback(() => {
    clearTimer();
    if (both.current) {
      both.current = false;
      setPhase("idle");
      if (own.current) {
        own.current.currentTime = 0;
        void own.current.play().catch(() => undefined);
      }
      return;
    }
    if (!loopRef.current) {
      setPhase("idle");
      return;
    }
    setPhase("your-turn");
    const turn = (useMedia ? clipMs / speed : Math.max(1500, clip.text.length * 90)) * 1.2 + 500;
    timer.current = window.setTimeout(() => loopRef.current && listen(), turn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useMedia, clipMs, speed, clip.text.length]);

  const onTime = (ms: number) => {
    if (phaseRef.current === "listening" && useMedia && ms >= clip.end_ms) {
      controls.current?.pause();
      afterListening();
    }
  };

  const stopAll = () => {
    clearTimer();
    both.current = false;
    own.current?.pause();
    setLoop(false);
    setPhase("idle");
    controls.current?.pause();
    stopSpeaking();
  };

  useEffect(() => () => clearTimer(), []);

  // another line of the same video: start fresh (the player stays, so it doesn't reload)
  useEffect(() => {
    if (shownLine.current === lineKey) return;
    shownLine.current = lineKey;
    clearTimer();
    setLoop(false);
    setPhase("idle");
    both.current = false;
    checking.current = null;
    controls.current?.pause();
    void recorder.stop(); // what was being said belongs to the line before: not kept
    void voice.stop();
    setLast(null);
    setLastBlob(null);
    setLastTiming(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineKey]);

  const record = async () => {
    if (recorder.recording) {
      const [result, heard] = await Promise.all([recorder.stop(), inTurns() ? "" : voice.stop()]);
      if (result && lineKey === shownLine.current) {
        setLastBlob(result.blob);
        upload.mutate({ line: lineKey, blob: result.blob, durationMs: result.durationMs, heard });
      }
      return;
    }
    stopAll();
    upload.reset();
    if (!inTurns()) setLast(null);
    const ok = await recorder.start();
    if (ok && voice.supported && !inTurns()) voice.start();
  };
  const recordRef = useRef(record);
  recordRef.current = record;
  useEffect(() => {
    if (!recorder.recording || !usesLocalCopy()) return;
    const limit = window.setTimeout(() => void recordRef.current(), RECORD_MS);
    return () => window.clearTimeout(limit);
  }, [recorder.recording]);

  // Checking your words on its own: listening ends when you press stop or, on Android, by itself after a pause.
  const checking = useRef<{ line: string; from: number } | null>(null);
  const heardWords = useRef(false);
  useEffect(() => {
    if (voice.listening) {
      heardWords.current = true;
      return;
    }
    const go = checking.current;
    if (!go || !heardWords.current) return;
    checking.current = null;
    heardWords.current = false;
    if (voice.text.trim()) upload.mutate({ line: go.line, blob: null, durationMs: Date.now() - go.from, heard: voice.text });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [voice.listening, voice.text]);
  const check = () => {
    if (voice.listening) {
      void voice.stop();
      return;
    }
    stopAll();
    upload.reset();
    setLast(null);
    heardWords.current = false;
    checking.current = { line: lineKey, from: Date.now() };
    voice.start();
  };
  const hearBoth = () => {
    stopAll();
    both.current = true;
    loopRef.current = false;
    listen();
  };
  const busy = recorder.recording || voice.listening;

  return (
    <Panel aria-labelledby="t-practice">
      <PanelTitle id="t-practice" aside={phase !== "idle" && <Chip tone="accent">{phase === "listening" ? "listen" : "your turn"}</Chip>}>
        Listen and repeat
      </PanelTitle>
      {useMedia && media.data && (
        <div className="mb-3 overflow-hidden rounded-xl">
          <MediaPlayer
            item={media.data}
            startMs={clip.start_ms}
            onReady={(c) => {
              controls.current = c;
            }}
            onTime={onTime}
            onPlaying={() => undefined}
          />
        </div>
      )}
      {!useMedia && !canSpeak() && <p className="mb-3 text-sm text-ink-3">This browser has no voice to read the line aloud.</p>}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" onClick={listen} disabled={busy}>
          <Icon name="playSolid" size={20} /> Listen
        </Button>
        <button
          type="button"
          aria-pressed={loop}
          disabled={busy}
          onClick={() => {
            if (loop) stopAll();
            else {
              setLoop(true);
              loopRef.current = true;
              listen();
            }
          }}
          className={cx(
            "min-h-12 rounded-xl px-4 text-sm font-semibold transition disabled:opacity-50",
            loop ? "border border-accent/60 bg-accent/15 text-accent" : "border border-white/16 bg-white/8 hover:bg-white/12",
          )}
        >
          {loop ? "Stop loop" : "Loop with pauses"}
        </button>
        <label className="flex items-center gap-2 text-sm text-ink-2">
          Speed
          <select
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            className="min-h-12 rounded-lg border border-white/14 bg-surface px-2 text-ink"
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="mt-5 flex flex-col items-center gap-3 border-t border-white/8 pt-5">
        {recorder.supported ? (
          <Button
            variant={recorder.recording ? "primary" : "secondary"}
            className="min-w-56"
            onClick={record}
            disabled={upload.isPending || (inTurns() && voice.listening)}
            aria-pressed={recorder.recording}
          >
            <Icon name={recorder.recording ? "stop" : "mic"} size={20} />
            {recorder.recording ? (inTurns() ? "Stop" : "Stop and compare") : upload.isPending ? "One moment…" : "Record yourself"}
          </Button>
        ) : (
          <p className="text-sm text-ink-3">This browser can't record audio.</p>
        )}
        {inTurns() && (
          <>
            <Button className="min-w-56" onClick={check} disabled={upload.isPending || recorder.recording} aria-pressed={voice.listening}>
              <Icon name={voice.listening ? "stop" : "check"} size={20} />
              {voice.listening ? "Stop and check" : "Check my words"}
            </Button>
            <p className="max-w-sm text-center text-xs leading-relaxed text-ink-3">
              Record to hear yourself beside the speaker. Then say the line once more to see which words come through: Android lets
              only one of the two use the microphone at a time.
            </p>
          </>
        )}
        {(recorder.recording || voice.listening) && voice.supported && !(inTurns() && recorder.recording) && (
          <p lang={lang} className="min-h-6 text-center text-sm text-ink-2">
            {voice.text || "…"}
          </p>
        )}
        {(recorder.error ?? voice.error) && <p role="alert" className="text-sm text-red-200">{recorder.error ?? voice.error}</p>}
        {upload.isError && <p role="alert" className="text-sm text-red-200">{upload.error.message}</p>}
        {!voice.supported && recorder.supported && (
          <p className="text-xs text-ink-3">No speech recognition in this browser: recordings are kept, but can't be compared word by word.</p>
        )}
      </div>

      {lastBlob && ownUrl && (
        <div className="mt-4 flex flex-col gap-3 rounded-xl border border-white/10 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <audio ref={own} controls src={ownUrl} className="h-12 min-w-0 flex-1" aria-label="Your recording" />
            <Button onClick={hearBoth} disabled={busy}>
              Hear both
            </Button>
          </div>
          <Waveform blob={lastBlob} />
          {lastTiming && <p className="text-sm text-ink-2">{timingText(lastTiming, useMedia ? clip.end_ms - clip.start_ms : null)}</p>}
        </div>
      )}
      {last && (
        <div className="mt-4 flex flex-col gap-3 rounded-xl border border-white/10 p-3">
          {last.similarity !== null ? (
            <>
              <div className="text-sm">
                <strong>{Math.round(last.similarity * 100)}%</strong> of the line was recognised.{" "}
                <span className="text-ink-3">Grey parts weren't heard; say them again.</span>
              </div>
              <p lang={lang} className="text-lg leading-relaxed">
                {last.diff.map((piece, i) => (
                  <span key={i} className={cx(piece.ok ? "text-good" : "text-ink-3 underline decoration-dotted")}>
                    {piece.text}
                    {lang === "ja" || lang === "zh" ? "" : " "}
                  </span>
                ))}
              </p>
            </>
          ) : (
            <p className="text-sm text-ink-2">Saved. Nothing was recognised, so there's no comparison this time.</p>
          )}
        </div>
      )}
      <p className="mt-3 text-[11px] text-ink-3">
        {usesLocalCopy()
          ? "Recordings stay on this phone: they aren't synced or backed up. Your scores are."
          : "Recordings stay in Lingo OS on your own devices."}{" "}
        {isNativeApp()
          ? "Checking your words uses Android's speech recognition; depending on your phone, that audio may be sent to Google."
          : "Word recognition uses your browser's speech service (Chrome and Edge send the audio to it)."}
      </p>
    </Panel>
  );
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Only what was measured: how long you spoke and paused, beside how long the subtitle line lasts. */
function timingText(t: SpeechTiming, lineMs: number | null): string {
  const pauses = t.pauses ? `, with ${t.pauses} pause${t.pauses === 1 ? "" : "s"} (${seconds(t.pause_ms)})` : ", without a pause";
  return `You spoke for ${seconds(t.speech_ms)}${pauses}.${lineMs ? ` The line lasts ${seconds(lineMs)} in the original.` : ""}`;
}

/** The recording's loudness over time, so pauses and rushed parts are visible. */
function Waveform({ blob }: { blob: Blob }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let cancelled = false;
    const draw = async () => {
      const context = new AudioContext();
      try {
        const audio = await context.decodeAudioData(await blob.arrayBuffer());
        const el = canvas.current;
        if (cancelled || !el) return;
        const data = audio.getChannelData(0);
        const width = (el.width = el.clientWidth * window.devicePixelRatio);
        const height = (el.height = 64 * window.devicePixelRatio);
        const ctx = el.getContext("2d");
        if (!ctx) return;
        ctx.clearRect(0, 0, width, height);
        ctx.fillStyle = getComputedStyle(el).color;
        const step = Math.max(1, Math.floor(data.length / width));
        for (let x = 0; x < width; x++) {
          let peak = 0;
          for (let i = x * step; i < (x + 1) * step && i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
          const h = Math.max(1, peak * height);
          ctx.fillRect(x, (height - h) / 2, 1, h);
        }
      } catch {
        // undecodable recording: no waveform
      } finally {
        void context.close();
      }
    };
    void draw();
    return () => {
      cancelled = true;
    };
  }, [blob]);
  return <canvas ref={canvas} className="h-16 w-full text-accent" aria-label="Waveform of your recording" role="img" />;
}

function Attempts({ lang, clipId, attempts }: { lang: string; clipId: number; attempts: ShadowAttempt[] }) {
  if (attempts.length === 0) return null;
  return (
    <Panel aria-labelledby="t-attempts">
      <PanelTitle id="t-attempts">Your attempts</PanelTitle>
      <ul className="flex flex-col gap-2">
        {attempts.map((a) => (
          <li key={a.id} className="well flex flex-wrap items-center gap-3 rounded-xl p-2.5 text-sm">
            <span className="w-20 shrink-0 text-xs text-ink-3">{formatDay(localDayOf(a.created_at))}</span>
            <span className="w-14 shrink-0 font-semibold">{a.similarity !== null ? `${Math.round(a.similarity * 100)}%` : "–"}</span>
            {a.heard !== null || !a.timing ? (
              <span lang={a.heard === null ? undefined : lang} className="min-w-0 flex-1 truncate text-ink-2">
                {a.heard ?? (inTurns() ? "Recording" : "(nothing recognised)")}
              </span>
            ) : (
              <span className="min-w-0 flex-1 text-ink-2">
                {seconds(a.timing.speech_ms)} of speech, {a.timing.pauses} pause{a.timing.pauses === 1 ? "" : "s"}
              </span>
            )}
            {!usesLocalCopy() ? (
              <AttemptAudio id={a.id} />
            ) : a.audio === "here" ? (
              <OwnRecording id={a.id} clipId={clipId} />
            ) : a.audio === "elsewhere" ? (
              <span className="text-xs text-ink-3">Recorded on another device</span>
            ) : null}
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function AttemptAudio({ id }: { id: number }) {
  const src = useMediaUrl(attemptAudio(id));
  const [missing, setMissing] = useState(false);
  if (missing) return <span className="text-xs text-ink-3">Recorded on another device</span>;
  return src ? <audio controls preload="metadata" src={src} onError={() => setMissing(true)} className="h-8 max-w-full" /> : null;
}

/** A recording kept on this phone: read when you play it, and deleted without touching its score. */
function OwnRecording({ id, clipId }: { id: number; clipId: number }) {
  const [src, setSrc] = useState<string | null>(null);
  const qc = useQueryClient();
  useEffect(() => () => void (src && URL.revokeObjectURL(src)), [src]);
  const load = useMutation({ mutationFn: () => api.shadowRecording(id), onSuccess: (audio) => setSrc(URL.createObjectURL(audio)) });
  const remove = useMutation({
    mutationFn: () => api.shadowDeleteRecording(id),
    onSuccess: () => {
      for (const key of [["shadow-clip", clipId], ["shadow-room"], ["shadow-clips"]]) void qc.invalidateQueries({ queryKey: key });
    },
  });
  const error = load.error ?? remove.error;
  return (
    <span className="flex flex-wrap items-center gap-1">
      {src ? (
        <audio controls autoPlay src={src} className="h-12 max-w-full" aria-label="Your recording" />
      ) : (
        <Button variant="ghost" disabled={load.isPending} onClick={() => load.mutate()}>
          <Icon name="playSolid" size={18} /> Play
        </Button>
      )}
      <Button
        variant="ghost"
        disabled={remove.isPending}
        aria-label="Delete this recording"
        onClick={() => {
          if (window.confirm("Delete this recording? A score measured with it stays.")) remove.mutate();
        }}
      >
        Delete
      </Button>
      {error && <span role="alert" className="text-xs text-red-200">{error.message}</span>}
    </span>
  );
}

const megabytes = (bytes: number) => (bytes < 100_000 ? "under 0.1 MB" : `${(bytes / 1_048_576).toFixed(1)} MB`);

/** How much room this phone's recordings take, and a way to delete them all. */
function RecordingRoom() {
  const room = useQuery({ queryKey: ["shadow-room"], queryFn: api.shadowRoom });
  const qc = useQueryClient();
  const clear = useMutation({
    mutationFn: api.shadowClearRecordings,
    onSuccess: (data) => {
      qc.setQueryData(["shadow-room"], data);
      for (const key of [["shadow-clip"], ["shadow-clips"]]) void qc.invalidateQueries({ queryKey: key });
    },
  });
  if (!room.data?.count) return null;
  return (
    <div className="mt-4 border-t border-white/8 pt-3 text-xs leading-relaxed text-ink-3">
      <p>
        {room.data.count} recording{room.data.count === 1 ? "" : "s"} on this phone, {megabytes(room.data.bytes)} of{" "}
        {Math.round(room.data.limit / 1_048_576)} MB. When that's full, the oldest are deleted; scores stay.
      </p>
      <Button
        variant="ghost"
        className="mt-1"
        disabled={clear.isPending}
        onClick={() => {
          if (window.confirm("Delete all your recordings on this phone? Your scores stay. This can't be undone.")) clear.mutate();
        }}
      >
        Delete all recordings
      </Button>
      {clear.isError && <p role="alert" className="text-red-200">{clear.error.message}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- shadowing a whole video or podcast episode

const WHY_TONE: Record<ShadowSource["why"], "accent" | "good" | "neutral"> = {
  "in progress": "accent",
  "saved for later": "accent",
  watched: "good",
  suggested: "neutral",
};

function sourcePicture(source: Pick<ShadowSource, "source" | "external_id" | "image">): string | null {
  if (source.source === "youtube" && source.external_id) return `https://i.ytimg.com/vi/${source.external_id}/mqdefault.jpg`;
  return source.image;
}

/** Choose a video or podcast episode (one with a transcript), or a text on the phone, to shadow line by line. */
function ShadowPicker({ lang, onPick, onCancel }: { lang: string; onPick: (media: Media) => void; onCancel: () => void }) {
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);
  const sources = useShadowSources(lang, debounced);
  const texts = useQuery({
    queryKey: ["shadow-texts", lang, debounced],
    queryFn: () => api.shadowTexts(lang, debounced),
    enabled: usesLocalCopy(),
    placeholderData: (previous) => previous,
  });
  return (
    <Panel aria-labelledby="t-pick" className="flex min-w-0 flex-col gap-3">
      <PanelTitle
        id="t-pick"
        aside={
          <Button variant="ghost" onClick={onCancel}>
            Close
          </Button>
        }
      >
        {usesLocalCopy() ? "Choose what to shadow" : "Shadow a video or podcast"}
      </PanelTitle>
      <p className="-mt-2 text-sm text-ink-2">
        Pick something with a transcript. You'll hear it a line at a time, say each line after the speaker, and see which words
        came through. What you're watching, saved for later or have shadowed before comes first.
      </p>
      <label className="flex items-center rounded-xl border border-white/12 bg-black/25 px-3">
        <span className="sr-only">Search videos and episodes</span>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search titles, channels, shows…"
          className="min-h-11 w-full bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
        />
      </label>
      {sources.isPending ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-20 rounded-2xl" />
          ))}
        </div>
      ) : sources.isError ? (
        <p role="alert" className="text-sm text-red-200">
          Couldn't load them: {sources.error.message}
        </p>
      ) : !sources.data?.length ? (
        <p className="text-sm text-ink-3">
          {debounced ? "Nothing with a transcript matches that." : "Nothing with a transcript yet: open a video or episode with captions first."}
        </p>
      ) : (
        <ul className={cx("flex flex-col gap-2", !texts.data?.length && "max-h-[68vh] overflow-y-auto pr-1")} aria-label="Videos and episodes to shadow">
          {sources.data.map((source) => (
            <li key={source.id}>
              <SourceRow source={source} onPick={() => onPick({ item: source.id })} />
            </li>
          ))}
        </ul>
      )}
      {texts.data && texts.data.length > 0 && (
        <section aria-labelledby="t-texts" className="flex flex-col gap-2">
          <h3 id="t-texts" className="mt-2 text-sm font-semibold">
            Texts on this phone
          </h3>
          <p className="-mt-1 text-xs text-ink-3">Read aloud a sentence at a time by the voice, for you to repeat.</p>
          <ul className="flex flex-col gap-2">
            {texts.data.map((text) => (
              <li key={text.id}>
                <TextRow text={text} onPick={() => onPick({ text: text.id })} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </Panel>
  );
}

function TextRow({ text, onPick }: { text: ShadowText; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex min-h-14 w-full items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.04] px-3 py-2 text-left transition hover:border-accent/40 hover:bg-white/[0.08]"
    >
      <Icon name="book" size={20} />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm leading-snug font-semibold">{text.title}</span>
        <span className="mt-0.5 block truncate text-xs text-ink-3">
          {[text.creator, text.shadowed ? `${text.shadowed} shadowed` : null].filter(Boolean).join(" · ") || "Text"}
        </span>
      </span>
    </button>
  );
}

function SourceRow({ source, onPick }: { source: ShadowSource; onPick: () => void }) {
  const picture = sourcePicture(source);
  const podcast = source.type === "podcast_episode";
  const band = source.band ? BANDS[source.band] : null;
  const minutes = source.duration_sec ? `${Math.round(source.duration_sec / 60)} min` : null;
  return (
    <button
      type="button"
      onClick={onPick}
      className="group flex w-full items-center gap-3 rounded-2xl border border-white/8 bg-white/[0.04] p-2 text-left transition hover:border-accent/40 hover:bg-white/[0.08]"
    >
      <span className={cx("relative shrink-0 overflow-hidden rounded-xl bg-black/40", podcast ? "size-16" : "aspect-video w-[120px]")}>
        {picture ? (
          <img src={picture} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <span className="grid size-full place-items-center text-ink-3">
            <Icon name={podcast ? "headphones" : "play"} size={22} />
          </span>
        )}
        {minutes && <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[10px] font-semibold">{minutes}</span>}
      </span>
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm leading-snug font-semibold group-hover:text-accent">{source.title}</span>
        <span className="mt-0.5 block truncate text-xs text-ink-3">
          {[podcast ? "Podcast" : "Video", source.creator, `${source.lines} lines`, source.shadowed ? `${source.shadowed} shadowed` : null]
            .filter(Boolean)
            .join(" · ")}
        </span>
        <span className="mt-1 flex flex-wrap gap-1">
          <Chip tone={WHY_TONE[source.why]} className="px-2 py-0.5 text-[11px]">
            {source.shadowed ? "shadowing" : source.why}
          </Chip>
          {band && <span className={cx("rounded-full px-2 py-0.5 text-[11px] font-semibold", band.tone)}>{band.label}</span>}
        </span>
      </span>
      <span aria-hidden="true" className="px-2 text-lg text-ink-3 group-hover:text-accent">
        <Icon name="forward" size={18} />
      </span>
    </button>
  );
}

interface Line {
  text: string;
  start_ms: number;
  end_ms: number;
  cue_id?: number;
}

/** A whole video or episode, a line at a time: hear it, say it, compare, next line. */
function ShadowSession({ lang, itemId, onChoose }: { lang: string; itemId: number; onChoose: () => void }) {
  const item = useContentItem(itemId);
  const transcript = useTranscript(itemId);
  const lines = useMemo<Line[]>(
    () =>
      (transcript.data?.cues ?? [])
        .filter((c) => c.text.trim() && c.end_ms > c.start_ms)
        .map((c) => ({ text: c.text, start_ms: c.start_ms, end_ms: c.end_ms, cue_id: c.id })),
    [transcript.data],
  );
  const error = item.error ?? transcript.error;
  if (error) return <CannotOpen message={error.message} onChoose={onChoose} />;
  if (!transcript.data) return <Skeleton className="h-96 rounded-[20px]" />;
  if (!lines.length) return <CannotOpen message="This one has no transcript lines to shadow." onChoose={onChoose} />;
  if (!item.data) return <Skeleton className="h-96 rounded-[20px]" />;
  return (
    <LineSession
      lang={lang}
      itemId={itemId}
      title={item.data.title}
      lines={lines}
      media={{ source: item.data.source, external_id: item.data.external_id, type: item.data.type }}
      onChoose={onChoose}
    />
  );
}

/** A text on the phone, a sentence at a time, read aloud by the voice. */
function TextSession({ lang, itemId, onChoose }: { lang: string; itemId: number; onChoose: () => void }) {
  const text = useQuery({ queryKey: ["shadow-text", itemId], queryFn: () => api.shadowText(itemId), staleTime: 60_000 });
  const lines = useMemo<Line[]>(() => (text.data?.lines ?? []).map((line) => ({ text: line, start_ms: 0, end_ms: 0 })), [text.data]);
  if (text.isError) return <CannotOpen message={text.error.message} onChoose={onChoose} />;
  if (!text.data) return <Skeleton className="h-96 rounded-[20px]" />;
  return (
    <LineSession
      lang={lang}
      itemId={itemId}
      title={text.data.title}
      lines={lines}
      media={null}
      note={text.data.more ? `The first ${lines.length} sentences.` : undefined}
      onChoose={onChoose}
    />
  );
}

function CannotOpen({ message, onChoose }: { message: string; onChoose: () => void }) {
  return (
    <Panel role="alert">
      <p className="text-sm text-ink-2">{message}</p>
      <Button className="mt-3" onClick={onChoose}>
        Choose another
      </Button>
    </Panel>
  );
}

function LineSession({
  lang,
  itemId,
  title,
  lines,
  media,
  note,
  onChoose,
}: {
  lang: string;
  itemId: number;
  title: string;
  lines: Line[];
  media: { source: string; external_id: string | null; type: string } | null;
  note?: string;
  onChoose: () => void;
}) {
  const progress = useShadowItemProgress(itemId);
  const qc = useQueryClient();
  const engaged = useEngagement(120_000);
  useTracker({ lang, activity: "shadowing", label: "Shadowing", active: engaged });
  // a video's line is known by its time, a text's by its words
  const keyOf = (line: { text?: string; start_ms: number }) => (media ? line.start_ms : (line.text ?? ""));
  const byLine = new Map<string | number, ShadowLineProgress>((progress.data ?? []).map((p) => [keyOf(p), p]));
  const bestOf = (line: Line) => byLine.get(keyOf(line))?.best ?? null;
  const [index, setIndex] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);

  // start at the first line you haven't said well yet
  const known = progress.data !== undefined || progress.isError;
  useEffect(() => {
    if (index !== null || !known) return;
    const next = lines.findIndex((line) => (bestOf(line) ?? 0) < 0.8);
    setIndex(next < 0 ? 0 : next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, known, index]);
  useEffect(() => {
    list.current?.querySelector(`[data-line="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const current = index === null ? undefined : lines[Math.min(index, lines.length - 1)];
  if (index === null || !current) return <Skeleton className="h-96 rounded-[20px]" />;

  const line = byLine.get(keyOf(current));
  const done = lines.filter((l) => (bestOf(l) ?? 0) >= 0.8).length;
  const clip: ShadowClip = {
    id: line?.clip_id ?? 0,
    language: lang,
    content_item_id: itemId,
    cue_id: current.cue_id ?? null,
    start_ms: current.start_ms,
    end_ms: current.end_ms,
    text: current.text,
    reference_kind: media ? "media" : "tts",
    favorite: false,
    practice_count: line?.attempts ?? 0,
    created_at: "",
    item_title: title,
    item_source: media?.source ?? null,
    external_id: media?.external_id ?? null,
    item_type: media?.type ?? null,
    best: line?.best ?? null,
    last_practised: null,
  };
  // the clip for this line is made the first time you record it (one per line, kept in "Your clips")
  const resolveClipId = async () => {
    if (line) return line.clip_id;
    const made = await api.shadowCreate({
      lang, text: current.text, content_item_id: itemId, cue_id: current.cue_id, start_ms: current.start_ms, end_ms: current.end_ms,
    });
    void qc.invalidateQueries({ queryKey: ["shadow-item", itemId] });
    return made.id;
  };
  const go = (to: number) => setIndex(Math.max(0, Math.min(lines.length - 1, to)));

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Panel className="glass-strong">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-xs text-ink-3">
              Shadowing “{title}” · line {index + 1} of {lines.length}
            </p>
            <p lang={lang} className="mt-1 text-xl leading-relaxed font-semibold md:text-2xl">
              {current.text}
            </p>
          </div>
          <Button variant="ghost" onClick={onChoose}>
            Choose another
          </Button>
        </div>
        <div className="mt-3">
          <ProgressBar value={lines.length ? done / lines.length : 0} label={`${done} of ${lines.length} lines said well`} />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button onClick={() => go(index - 1)} disabled={index === 0}>
            <Icon name="prev" size={18} /> Previous line
          </Button>
          <Button variant={line && line.attempts > 0 ? "primary" : "secondary"} onClick={() => go(index + 1)} disabled={index >= lines.length - 1}>
            Next line <Icon name="next" size={18} />
          </Button>
          {line?.best != null && <Chip tone={line.best >= 0.8 ? "good" : "accent"}>best {Math.round(line.best * 100)}%</Chip>}
        </div>
      </Panel>
      <Practice lang={lang} clip={clip} resolveClipId={resolveClipId} />
      <Panel aria-labelledby="t-lines" className="p-3">
        <PanelTitle id="t-lines">All lines</PanelTitle>
        {note && <p className="mb-2 text-xs text-ink-3">{note}</p>}
        <ol ref={list} className="flex max-h-[40vh] flex-col gap-0.5 overflow-y-auto">
          {lines.map((l, n) => (
            <LineRow key={n} lang={lang} text={l.text} n={n} active={n === index} best={bestOf(l)} onPick={() => go(n)} />
          ))}
        </ol>
      </Panel>
    </div>
  );
}

function LineRow({ lang, text, n, active, best, onPick }: { lang: string; text: string; n: number; active: boolean; best: number | null; onPick: () => void }) {
  return (
    <li data-line={n}>
      <button
        type="button"
        onClick={onPick}
        aria-current={active}
        className={cx("flex min-h-12 w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition", active ? "bg-accent/15" : "hover:bg-white/6")}
      >
        <span className="w-7 shrink-0 text-right text-xs text-ink-3 tabular-nums">{n + 1}</span>
        <span lang={lang} className={cx("min-w-0 flex-1", active ? "text-ink" : "text-ink-2")}>
          {text}
        </span>
        {best !== null && (
          <span className={cx("shrink-0 text-xs font-semibold tabular-nums", best >= 0.8 ? "text-good" : "text-warn")}>{Math.round(best * 100)}%</span>
        )}
      </button>
    </li>
  );
}
