import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../api/client";
import { useActiveLanguage, useLevelMutation, useLevelOverview } from "../api/hooks";
import type { LevelOverview, VocabBand, VocabItem, VocabResult, VocabStep, VocabTestWord } from "../api/types";
import { Button, Chip, Panel, PanelTitle, ProgressBar, Skeleton, cx } from "../components/ui";
import { formatDay, localDayOf } from "../lib/format";

type Mode = { kind: "overview" } | { kind: "test"; id: number; step: VocabStep };

/** The Level Lab: one adaptive test, on the computer, and what it says about your level. */
export function LevelPage() {
  const { code, language } = useActiveLanguage();
  const overview = useLevelOverview(code);
  const [mode, setMode] = useState<Mode>({ kind: "overview" });
  const start = useLevelMutation(api.vocabTestStart);

  useEffect(() => setMode({ kind: "overview" }), [code]);

  if (mode.kind === "test") {
    return <TestRunner lang={code} id={mode.id} initial={mode.step} onExit={() => setMode({ kind: "overview" })} />;
  }

  return (
    <div className="flex flex-col gap-4">
      <header className="px-1 pt-1">
        <h1 className="text-[28px] font-bold tracking-tight">Level Lab · {language?.name}</h1>
        <p className="mt-1.5 max-w-2xl text-sm text-ink-2">
          One adaptive test replaces the hours-only guess. Every result is a range, never an exact number.
        </p>
      </header>
      {overview.isPending ? (
        <Skeleton className="h-72 rounded-[20px]" />
      ) : overview.isError ? (
        <Panel role="alert">Could not load the Level Lab: {overview.error.message}</Panel>
      ) : (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))]">
          <SummaryCard data={overview.data} />
          <Panel aria-labelledby="t-test">
            <PanelTitle id="t-test" aside={<Chip>about 15 minutes</Chip>}>
              Test
            </PanelTitle>
            <VocabSummary data={overview.data} />
            <p className="mt-3 text-sm leading-relaxed text-ink-2">
              Three parts, easy words first: pick the meaning of each word, then type what words mean, then translate a few
              short sentences. Each next word is the one that narrows your result the most, and the test goes on until the
              range is narrow or it reaches 100 questions. Cognates and easy compounds are left out, and a few made-up words
              catch guessing. An AI you choose in Settings marks the typed answers and translations.
            </p>
            {start.isError && <p role="alert" className="mt-2 text-sm text-red-200">{start.error.message}</p>}
            {overview.data.test.ready ? (
              <Button
                variant="primary"
                className="mt-4 w-full"
                disabled={start.isPending}
                onClick={() => start.mutate(code, { onSuccess: (step) => setMode({ kind: "test", id: step.assessment_id, step }) })}
              >
                {start.isPending ? "Preparing…" : overview.data.skills.vocabulary ? "Retake the test" : "Start the test"}
              </Button>
            ) : (
              <div className="well mt-4 rounded-xl px-3 py-2.5 text-sm text-ink-2" role="status">
                <p>{overview.data.test.reason}</p>
                {overview.data.test.where === "computer" && (
                  <Link to="/settings" hash="ai" className="mt-1.5 inline-block font-semibold text-accent hover:underline">
                    Open Settings → AI
                  </Link>
                )}
              </div>
            )}
          </Panel>
        </div>
      )}
    </div>
  );
}

function SummaryCard({ data }: { data: LevelOverview }) {
  const profile = data.profile;
  const vocab = data.skills.vocabulary?.result;
  return (
    <Panel aria-labelledby="t-summary" className="glass-strong">
      <PanelTitle id="t-summary" aside={<Chip tone={profile?.measured ? "good" : "warn"}>{profile?.measured ? "measured" : "hours only · low confidence"}</Chip>}>
        Where you are
      </PanelTitle>
      {profile?.measured && vocab ? (
        <>
          <div className="text-3xl font-bold">≈ {vocab.vocabulary?.toLocaleString("en")} words</div>
          <p className="mt-1 text-sm text-ink-2">
            90% likely between {vocab.low?.toLocaleString("en")} and {vocab.high?.toLocaleString("en")}
          </p>
          <BandLine band={vocab.band} low={vocab.band_low} high={vocab.band_high} jlpt={vocab.jlpt} jlptLow={vocab.jlpt_low} jlptHigh={vocab.jlpt_high} />
          {!vocab.curve && (
            <p className="mt-3 rounded-xl bg-orange-400/15 p-3 text-sm text-ink-2">
              This comes from the older version of the test, which counted words you can read from English (Hygiene, intuitiv)
              and easy compounds, so it is probably too high. Retake the test to replace it.
            </p>
          )}
        </>
      ) : (
        <>
          <div className="text-3xl font-bold">{guessRange(profile?.vocab_size, profile?.confidence)} words</div>
          <p className="mt-1 text-sm text-ink-2">
            A rough range (confidence {Math.round((profile?.confidence ?? 0) * 100)}%), guessed from{" "}
            {data.hours_estimate.basis === "chosen level"
              ? `the level you chose (${data.hours_estimate.start_label})`
              : `${data.hours_estimate.adjusted_hours} difficulty-adjusted hours`}{" "}
            (roadmap level {data.hours_estimate.level} of{" "}
            {data.hours_estimate.max_level}). The test replaces it with a measurement.
          </p>
        </>
      )}
      <ReadingFromVocabulary data={data} />
    </Panel>
  );
}

function BandLine(props: { band?: string | null; low?: string | null; high?: string | null; jlpt?: string | null; jlptLow?: string | null; jlptHigh?: string | null }) {
  if (!props.band) return null;
  return (
    <p className="mt-3 text-sm text-ink-2">
      Vocabulary band ≈ <strong className="text-ink">{props.band}</strong>
      {props.low !== props.high && ` (likely ${props.low}–${props.high})`}
      {props.jlpt && (
        <>
          {" "}· JLPT ≈ <strong className="text-ink">{props.jlpt}</strong>
          {props.jlptLow !== props.jlptHigh && ` (${props.jlptLow}–${props.jlptHigh})`}
        </>
      )}
      <span className="block text-xs text-ink-3">Bands from vocabulary size are approximate.</span>
    </p>
  );
}

function VocabSummary({ data }: { data: LevelOverview }) {
  const skill = data.skills.vocabulary;
  const result = skill?.result;
  if (!result?.vocabulary) return <p className="text-sm text-ink-3">Not measured yet.</p>;
  return (
    <>
      <p className="text-sm text-ink-2">
        Last result: <strong className="text-ink">≈ {result.vocabulary.toLocaleString("en")} words</strong>
        {result.low != null && result.high != null && ` (${result.low.toLocaleString("en")}–${result.high.toLocaleString("en")})`}
        {skill?.last_tested_at && ` · ${formatDay(localDayOf(skill.last_tested_at))}`}
      </p>
      {result.curve?.length ? (
        <div className="mt-3">
          <KnowledgeCurve curve={result.curve} compact />
        </div>
      ) : (
        <p className="mt-2 text-xs text-ink-3">
          Measured with the older version of the test, which counted words that look like English. Retake it for a truer result.
        </p>
      )}
    </>
  );
}

/** The reading band your vocabulary suggests. */
function ReadingFromVocabulary({ data }: { data: LevelOverview }) {
  const vocab = data.skills.vocabulary;
  if (!vocab?.band || !vocab.result?.curve) return null;
  return (
    <p className="mt-3 text-sm text-ink-2">
      Reading, from your vocabulary: <strong className="text-ink">≈ {vocab.band}</strong>
      {vocab.band_low !== vocab.band_high && ` (likely ${vocab.band_low}–${vocab.band_high})`}
    </p>
  );
}

// ---------------------------------------------------------------- the test

function TestRunner({ lang, id, initial, onExit }: { lang: string; id: number; initial: VocabStep; onExit: () => void }) {
  const [step, setStep] = useState<VocabStep>(initial);
  const [text, setText] = useState("");
  const answer = useLevelMutation((v: { itemId: number; choice?: number | null; text?: string | null; ms: number | null }) =>
    api.vocabTestAnswer(id, v.itemId, { choice: v.choice, text: v.text }, v.ms),
  );
  const finish = useLevelMutation(() => api.vocabTestFinish(id));
  const busy = answer.isPending || finish.isPending;
  const item = step.done ? null : step.item;
  // How long each answer takes: a word you know is recognised at once, one you work out takes longer.
  const shownAt = useRef(0);
  const untimed = useRef(false);
  const field = useRef<HTMLInputElement & HTMLTextAreaElement>(null);

  useEffect(() => {
    shownAt.current = performance.now();
    untimed.current = document.visibilityState !== "visible";
    setText("");
    field.current?.focus();
  }, [item?.id]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState !== "visible") untimed.current = true;
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  const send = useCallback(
    (value: { choice?: number | null; text?: string | null }) => {
      if (!item || busy) return;
      const ms = untimed.current ? null : Math.round(performance.now() - shownAt.current);
      answer.mutate({ itemId: item.id, ...value, ms }, { onSuccess: setStep });
    },
    [item, busy, answer],
  );

  useEffect(() => {
    if (!item || item.kind !== "choice") return;
    const options = item.options ?? [];
    const onKey = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const n = Number(event.key);
      if (n >= 1 && n <= options.length) send({ choice: n - 1 });
      else if (event.key === "0" || event.key.toLowerCase() === "n" || event.key === "?") send({ choice: null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [item, send]);

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <div className="flex items-center justify-between px-1">
        <h1 className="text-xl font-bold">Test</h1>
        <Button variant="ghost" onClick={onExit}>
          {step.done ? "Back to Level Lab" : "Leave (not saved)"}
        </Button>
      </div>

      {step.done ? (
        <VocabResultCard step={step} onExit={onExit} />
      ) : (
        item && (
          <Panel className="glass-strong flex flex-col items-center gap-6 py-10 text-center">
            <div className="w-full max-w-sm">
              <p className="mb-2 text-xs font-semibold text-ink-2">
                {item.stage.extra ? "Narrowing it down" : `Part ${item.stage.number} of ${item.stage.of}`} · {item.stage.name}
              </p>
              <ProgressBar value={progress(item)} label="Test progress" />
              <p className="mt-2 text-xs text-ink-3">
                {item.answered} answered · at most {item.max}
                {item.precision && ` · range ×${item.precision.ratio.toFixed(1)} wide, stops at ×${item.precision.target}`}
              </p>
            </div>

            {item.kind === "sentence" ? (
              <div lang={lang} className="max-w-xl text-2xl font-semibold leading-snug" aria-live="polite">
                {item.sentence}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-1" aria-live="polite">
                <div lang={lang} className="text-5xl font-bold tracking-tight">
                  {item.word}
                </div>
                {item.reading && (
                  <div lang={lang} className="text-sm text-ink-3">
                    {item.reading}
                  </div>
                )}
              </div>
            )}

            {item.kind === "choice" ? (
              <>
                <p className="text-sm text-ink-2">What does it mean?</p>
                <div className="grid w-full max-w-lg gap-2 sm:grid-cols-2" role="group" aria-label="Meanings">
                  {(item.options ?? []).map((option, index) => (
                    <button
                      key={`${item.id}-${index}`}
                      type="button"
                      disabled={busy}
                      onClick={() => send({ choice: index })}
                      className="flex min-h-12 items-center rounded-xl border border-white/16 bg-white/6 px-3 py-2 text-left text-sm text-ink transition hover:bg-white/12 disabled:opacity-50"
                    >
                      <kbd className="mr-2.5 font-sans text-xs text-ink-3">{index + 1}</kbd>
                      {option}
                    </button>
                  ))}
                </div>
                <Button variant="secondary" className="w-full max-w-lg" disabled={busy} onClick={() => send({ choice: null })}>
                  I don't know this word <kbd className="ml-2 font-sans text-xs text-ink-3">0</kbd>
                </Button>
                <p className="max-w-md text-xs leading-relaxed text-ink-3">
                  Only pick a meaning you recognise: a lucky guess makes the result less accurate, and a few made-up words are
                  mixed in to see how often you guess. How quickly you answer counts a little too.
                </p>
              </>
            ) : (
              <form
                className="flex w-full max-w-lg flex-col gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (text.trim()) send({ text: text.trim() });
                }}
              >
                <label className="text-sm text-ink-2" htmlFor="level-answer">
                  {item.kind === "typed" ? "What does it mean? Type it in English." : "What does it say? Translate it into English."}
                </label>
                {item.kind === "typed" ? (
                  <input
                    id="level-answer"
                    ref={field}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={200}
                    value={text}
                    disabled={busy}
                    onChange={(e) => setText(e.target.value)}
                    className="min-h-12 rounded-xl border border-white/16 bg-black/30 px-3 text-center text-lg text-ink outline-none focus:border-accent/60"
                  />
                ) : (
                  <textarea
                    id="level-answer"
                    ref={field}
                    rows={3}
                    maxLength={600}
                    value={text}
                    disabled={busy}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        if (text.trim()) send({ text: text.trim() });
                      }
                    }}
                    className="rounded-xl border border-white/16 bg-black/30 px-3 py-2 text-ink outline-none focus:border-accent/60"
                  />
                )}
                <div className="grid gap-2 sm:grid-cols-2">
                  <Button type="submit" variant="primary" disabled={busy || !text.trim()}>
                    {answer.isPending ? "Marking…" : "Send"}
                  </Button>
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => send({ text: null })}>
                    {item.kind === "typed" ? "I don't know this word" : "I can't translate it"}
                  </Button>
                </div>
                <p className="text-xs leading-relaxed text-ink-3">
                  {item.kind === "typed"
                    ? "Any meaning in your own words counts; spelling doesn't matter. Your AI marks it."
                    : "Rough is fine: what counts is whether the meaning of each word comes across. Your AI marks it."}
                </p>
              </form>
            )}

            {answer.isError && (
              <p role="alert" className="text-sm text-red-200">
                {answer.error.message}
              </p>
            )}
            {item.answered >= 12 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => finish.mutate(undefined, { onSuccess: setStep })}
                className="text-xs text-ink-3 underline hover:text-ink-2"
              >
                Finish now (the result is kept, but it is less precise)
              </button>
            )}
          </Panel>
        )
      )}
    </div>
  );
}

/** How far along the test is: the planned parts, then how close the range is to narrow enough (or the cap). */
function progress(item: VocabItem): number {
  const byCount = item.answered / item.max;
  if (!item.precision) return Math.min(1, byCount);
  const { ratio, target } = item.precision;
  const byWidth = ratio <= target ? 1 : Math.max(0, 1 - Math.log(ratio / target) / Math.log(8));
  return Math.min(1, Math.max(byCount, byWidth * 0.95));
}

const BAND_LABEL = (from: number, to: number) => (from <= 1 ? `top ${to / 1000}k` : `${(from - 1) / 1000}k–${to / 1000}k`);

/** How much of each frequency band you know: the estimate, its 90% range, and what you answered there. */
function KnowledgeCurve({ curve, compact = false }: { curve: VocabBand[]; compact?: boolean }) {
  return (
    <div className={cx("flex flex-col", compact ? "gap-1.5" : "gap-2")}>
      {curve.map((band) => {
        const label = BAND_LABEL(band.from, band.to);
        return (
          <div key={band.from} className="grid grid-cols-[4.5rem_1fr_3rem] items-center gap-2 text-xs">
            <span className="text-ink-3">{label}</span>
            <div
              className="relative h-3 overflow-hidden rounded-full bg-white/10"
              role="img"
              aria-label={`${label} most common words: about ${Math.round(band.known * 100)}% known (likely ${Math.round(band.low * 100)}–${Math.round(band.high * 100)}%)`}
            >
              <div
                className="absolute inset-y-0 rounded-full bg-accent/25"
                style={{ left: `${band.low * 100}%`, width: `${Math.max(0, band.high - band.low) * 100}%` }}
              />
              <div className="absolute inset-y-0 left-0 rounded-full bg-accent" style={{ width: `${band.known * 100}%` }} />
            </div>
            <span className="text-right font-semibold tabular-nums text-ink">{Math.round(band.known * 100)}%</span>
            {!compact && band.asked > 0 && (
              <span className="col-start-2 -mt-1 text-[11px] text-ink-3">
                {band.right} of {band.asked} right here
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

const OUTCOMES: { key: VocabTestWord["outcome"][]; title: string }[] = [
  { key: ["knew", "understood"], title: "Words you knew" },
  { key: ["worked out", "partly"], title: "Half-known (right but slowly, or partly right)" },
  { key: ["missed", "didn't know"], title: "Words to look out for" },
];

const KIND_LABEL: Record<string, string> = { choice: "Picked the meaning", typed: "Typed the meaning", sentence: "In sentences" };

function VocabResultCard({ step, onExit }: { step: Extract<VocabStep, { done: true }>; onExit: () => void }) {
  if (step.abandoned || !step.result) {
    return (
      <Panel>
        <p className="text-sm text-ink-2">{step.reason ?? "The test ended without a result."}</p>
        <Button className="mt-4" onClick={onExit}>
          Back
        </Button>
      </Panel>
    );
  }
  const r: VocabResult = step.result;
  return (
    <div className="flex flex-col gap-4">
      <Panel className="glass-strong">
        <PanelTitle aside={<Chip tone="good">saved to your profile</Chip>}>Your result</PanelTitle>
        <div className="text-4xl font-bold">≈ {r.vocabulary.toLocaleString("en")} words</div>
        <p className="mt-1 text-sm text-ink-2">
          90% likely between {r.low.toLocaleString("en")} and {r.high.toLocaleString("en")} known words (dictionary forms)
        </p>
        <BandLine band={r.band} low={r.band_low} high={r.band_high} jlpt={r.jlpt} jlptLow={r.jlpt_low} jlptHigh={r.jlpt_high} />
        {r.band_probability != null && r.band && (
          <p className="mt-1 text-xs text-ink-3">{Math.round(r.band_probability * 100)}% likely to be {r.band}.</p>
        )}
        {r.precision && <PrecisionNote precision={r.precision} />}
        {r.by_kind && (
          <dl className="mt-4 grid grid-cols-3 gap-2 text-center text-sm">
            {(["choice", "typed", "sentence"] as const).map((kind) => {
              const tally = r.by_kind?.[kind];
              return (
                <div key={kind} className="well rounded-xl p-3">
                  <dt className="text-xs text-ink-3">{KIND_LABEL[kind]}</dt>
                  <dd className="mt-1 font-semibold">{tally ? `${tally.right} of ${tally.asked}` : "–"}</dd>
                </div>
              );
            })}
          </dl>
        )}
        <dl className="mt-2 grid grid-cols-3 gap-2 text-center text-sm">
          <div className="well rounded-xl p-3">
            <dt className="text-xs text-ink-3">Words answered</dt>
            <dd className="mt-1 font-semibold">{r.words_answered}</dd>
          </div>
          <div className="well rounded-xl p-3">
            <dt className="text-xs text-ink-3">Made-up words</dt>
            <dd className="mt-1 font-semibold">{r.pseudo_shown}</dd>
          </div>
          <div className={cx("well rounded-xl p-3", r.pseudo_claimed > 0 && "ring-1 ring-orange-300/50")}>
            <dt className="text-xs text-ink-3">…given a meaning</dt>
            <dd className="mt-1 font-semibold">{r.pseudo_claimed}</dd>
          </div>
        </dl>
        {r.pseudo_claimed > 0 && (
          <p className="mt-2 text-xs text-ink-3">
            You picked a meaning for {r.pseudo_claimed} made-up {r.pseudo_claimed === 1 ? "word" : "words"}, so the estimate
            allows for some lucky guesses.
          </p>
        )}
      </Panel>

      {r.curve && r.curve.length > 0 && (
        <Panel aria-labelledby="t-curve">
          <PanelTitle id="t-curve">How much of each frequency band you know</PanelTitle>
          <KnowledgeCurve curve={r.curve} />
          <p className="mt-3 text-xs leading-relaxed text-ink-3">
            “top 1k” is the 1,000 most common words, “1k–2k” the next thousand, and so on. The lighter bar is the likely range.
            Words that look like English (cognates), compounds you can work out from their parts, and names are left out of
            the test, so this counts words you have really learned.
          </p>
        </Panel>
      )}

      {r.words && r.words.length > 0 && (
        <Panel aria-labelledby="t-words">
          <PanelTitle id="t-words">The words in this test</PanelTitle>
          <div className="flex flex-col gap-2">
            {OUTCOMES.map(({ key, title }) => {
              const words = r.words!.filter((w) => key.includes(w.outcome));
              if (!words.length) return null;
              return (
                <details key={title} className="well rounded-xl p-3" open={key.includes("missed")}>
                  <summary className="cursor-pointer text-sm font-semibold">
                    {title} <span className="font-normal text-ink-3">({words.length})</span>
                  </summary>
                  <ul className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
                    {words.map((w) => (
                      <li key={`${w.kind}-${w.word}`} className="flex min-w-0 flex-col" title={w.sentence ?? undefined}>
                        <span className="flex gap-2">
                          <span className="font-semibold">{w.word}</span>
                          <span className="truncate text-ink-2">{w.meaning}</span>
                        </span>
                        {w.answer && w.kind === "typed" && <span className="truncate text-xs text-ink-3">you wrote “{w.answer}”</span>}
                        {w.kind === "sentence" && <span className="text-xs text-ink-3">in a sentence</span>}
                      </li>
                    ))}
                  </ul>
                </details>
              );
            })}
          </div>
          <p className="mt-3 text-xs leading-relaxed text-ink-3">
            Words you recognised at once or explained right are now marked known, half-known ones familiar; the rest come back
            in what you read and watch. Retake the test in a few weeks.
          </p>
        </Panel>
      )}

      <Button onClick={onExit}>Back to Level Lab</Button>
    </div>
  );
}

/** How precise the range came out, and why the test stopped. */
function PrecisionNote({ precision }: { precision: NonNullable<VocabResult["precision"]> }) {
  const why =
    precision.stop === "precise"
      ? "The test stopped once the range was this narrow and your band was settled."
      : precision.stop === "cap"
        ? "The test reached its 100 questions: your answers vary more than usual, so the range stays a little wider."
        : precision.stop === "early"
          ? "You ended the test early, so this range is wider than a full test would give."
          : "The test asked everything it planned.";
  return (
    <p className={cx("mt-2 text-xs", precision.stop === "early" ? "text-warn" : "text-ink-3")}>
      Range ×{precision.ratio.toFixed(2)} wide (high ÷ low). {why}
    </p>
  );
}

/** An unmeasured guess as a range that narrows with confidence: never a single exact-looking number. */
function guessRange(size: number | undefined, confidence: number | undefined): string {
  if (!size) return "–";
  const spread = 0.6 * (1 - Math.max(0, Math.min(1, confidence ?? 0)));
  const round = (n: number) => Math.round(n / 100) * 100;
  return `${round(size * (1 - spread)).toLocaleString("en")}–${round(size * (1 + spread)).toLocaleString("en")}`;
}
