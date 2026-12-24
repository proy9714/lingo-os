import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { api, usesLocalCopy } from "../api/client";
import { useAiStatus, useLanguageCatalog, useSetStatus, useWordProgress } from "../api/hooks";
import type { AnnotatedToken, DictEntry, GrammarBreakdown, LookupResult, WordStatus } from "../api/types";
import { canSpeak, speak } from "../lib/speech";
import { tick } from "../lib/haptic";
import { phraseOf, spanOf, wordBeside } from "../lib/phrase";
import { type Selection, useLookupStore } from "../state/lookup";
import { useUi } from "../state/ui";
import { usePhoneLayout } from "../lib/layout";
import { BottomSheet } from "./BottomSheet";
import { Icon } from "./Icon";
import { byPartOfSpeech, shortMeaning } from "../lib/senses";
import { Button, Chip, cx } from "./ui";

const STATUS_BUTTONS: { status: WordStatus; label: string }[] = [
  { status: "seen", label: "New" },
  { status: "learning", label: "Learning" },
  { status: "familiar", label: "Familiar" },
  { status: "known", label: "Known" },
  { status: "ignored", label: "Ignore" },
];

export function LookupPanel() {
  const selection = useLookupStore((s) => s.selection);
  const close = useLookupStore((s) => s.close);
  const [result, setResult] = useState<LookupResult | null>(null);
  const [fitting, setFitting] = useState<string | null>(null);
  const lookup = useMutation({ mutationFn: api.lookup, onSuccess: setResult });
  const setStatus = useSetStatus();
  const catalog = useLanguageCatalog().data;

  useEffect(() => {
    if (!selection) return;
    setResult(null);
    setFitting(null);
    const { token, lang } = selection;
    lookup.mutate({
      lang, lemma: token.lemma, reading: token.reading, pos: token.pos, forms: token.forms, record: token.learnable,
      content_item_id: selection.contentItemId ?? null,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.nonce]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const phone = usePhoneLayout();
  const sheet = useRef<HTMLElement>(null);
  useEffect(() => {
    const panel = sheet.current;
    if (!panel || !selection) return;
    return keepWordInSight(panel);
  }, [selection?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!selection) return null;
  const { token, lang, sentence } = selection;
  const state = result?.state ?? null;
  const currentStatus: WordStatus = state?.status ?? "seen";
  const phrase = isPhrase(selection);
  const [first, ...others] = byPartOfSpeech(result?.entries ?? [], token.pos, token.reading);

  // the lookup's lemma: on the phone, a word it split itself is saved under the dictionary's form ("Hause" as "Haus")
  const change = (status: WordStatus, save = false) =>
    setStatus.mutate(
      {
        lang,
        lemma: result?.lemma || token.lemma,
        reading: token.reading,
        pos: token.pos,
        status,
        save,
        context:
          save && sentence
            ? { sentence, surface: selection.surface, locator: selection.locator, content_item_id: selection.contentItemId }
            : undefined,
      },
      {
        onSuccess: (newState) => {
          tick();
          setResult((prev) => (prev ? { ...prev, state: newState } : prev));
        },
      },
    );

  const inflection = result?.inflections[0];
  const body = (
    <>
      <div className={cx("flex items-start justify-between gap-3 p-5 pb-3", phone && "pt-0")}>
        <div className="min-w-0">
          {token.reading && token.reading !== token.display && <div className="text-sm text-ink-2">{token.reading}</div>}
          <div className="flex items-center gap-2">
            {/* long words (German compounds) wrap and get smaller rather than being cut off */}
            <h2
              lang={lang}
              className={cx("min-w-0 font-bold leading-tight hyphens-auto [overflow-wrap:anywhere]", token.display.length > 14 ? "text-[21px]" : "text-[26px]")}
            >
              {token.display}
            </h2>
            {canSpeak() && (
              <button
                type="button"
                onClick={() => speak(token.display, lang)}
                aria-label="Play pronunciation"
                className="flex size-10 shrink-0 items-center justify-center rounded-full border border-white/18 bg-white/8 hover:bg-white/14"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M4 9v6h4l5 4V5L8 9z" />
                  <path d="M16.5 8.5a5 5 0 0 1 0 7" />
                </svg>
              </button>
            )}
          </div>
          <div className="mt-1 flex flex-wrap gap-1.5 text-xs text-ink-3">
            {/* separated by dots, with none in front when the first is missing (no part of speech on a phone alone) */}
            {[
              token.pos ? token.pos.toLowerCase() : null,
              result?.rank ? `frequency rank ${result.rank.toLocaleString("en")}` : null,
              state?.lookups ? `looked up ${state.lookups}×` : null,
            ]
              .filter((part): part is string => part !== null)
              .map((part, n) => (
                <span key={part}>{n ? `· ${part}` : part}</span>
              ))}
          </div>
        </div>
        <button type="button" onClick={close} aria-label="Close lookup" className="flex size-11 shrink-0 items-center justify-center rounded-xl text-ink-2 hover:bg-white/8">
          <Icon name="close" size={20} />
        </button>
      </div>

      <div className="flex flex-col gap-3 overflow-y-auto px-5 pb-5">
        {inflection && inflection.lemma !== inflection.form && (
          <div className="rounded-xl bg-accent/12 px-3 py-2 text-sm">
            <span lang={lang}>{inflection.form}</span> → <strong lang={lang}>{inflection.lemma}</strong>
            {inflection.rules[0] && <span className="text-ink-2"> · {inflection.rules[0]}</span>}
          </div>
        )}

        {/* what it means comes first: in this sentence (AI, when it's on), then the dictionary */}
        {sentence && <MeaningHere selection={selection} onFittingSense={setFitting} />}
        {lookup.isPending && <p className="text-sm text-ink-2">Looking up…</p>}
        {lookup.isError && <p role="alert" className="text-sm text-red-200">{lookup.error.message}</p>}
        {result?.missing_dictionary && (
          <p className="well rounded-xl p-3 text-sm text-ink-2">
            {catalog?.find((l) => l.code === lang)?.installing
              ? "The dictionary for this language is still downloading. It will be ready in a few minutes."
              : usesLocalCopy()
                ? <DownloadHere lang={lang} />
                : "No dictionary for this language here yet: download it under Settings → Languages."}
          </p>
        )}
        {result && !result.missing_dictionary && result.entries.length === 0 && !result.compound?.length && (
          <p className="well rounded-xl p-3 text-sm text-ink-2">No dictionary entry found for this {phrase ? "phrase as a whole" : "word"}.</p>
        )}
        {result?.compound && result.compound.length > 0 && result.entries.length === 0 && (
          <section className="well rounded-xl p-3" aria-label="Parts of this compound">
            <p className="text-xs font-semibold tracking-wide text-ink-3 uppercase">A compound: its parts</p>
            <p className="mt-1 text-lg font-semibold" lang={selection?.lang}>
              {result.compound.map((p) => p.term).join(" + ")}
            </p>
            <ul className="mt-2 flex flex-col gap-1 text-sm">
              {result.compound.map((p, n) => (
                <li key={`${p.part}-${n}`}>
                  <span className="font-semibold" lang={selection?.lang}>
                    {p.term}
                  </span>
                  <span className="text-ink-2"> · {p.gloss ?? "no entry"}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {first && <Entry entry={first} lang={lang} fitting={fitting} />}
        {phrase && selection.line && <PhraseWords selection={selection} />}
        <Widen selection={selection} />

        {(token.learnable || phrase) && (
          <>
            {/* a phrase has no status of its own until you save it */}
            {(!phrase || state) && <div role="group" aria-label="Word status" className="flex flex-wrap gap-1.5 phone:grid phone:grid-cols-5 phone:[&>button]:min-h-11 phone:[&>button]:px-0">
              {STATUS_BUTTONS.map(({ status, label }) => (
                <button
                  key={status}
                  type="button"
                  aria-pressed={currentStatus === status}
                  disabled={setStatus.isPending}
                  onClick={() => change(status)}
                  className={cx(
                    "min-h-10 rounded-xl px-3.5 text-[13px] font-semibold transition",
                    currentStatus === status ? "border border-white bg-white/18 text-white" : "border border-white/14 text-ink-2 hover:bg-white/8",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>}
            <WordStanding id={state?.lexeme_id} status={currentStatus} />
            <Button variant="primary" disabled={setStatus.isPending} onClick={() => change(currentStatus === "known" ? "known" : "learning", true)}>
              {state?.saved ? "Saved · add this sentence too" : `Save ${phrase ? "this phrase" : "to my words"}, with this sentence`}
            </Button>
          </>
        )}

        {sentence && <SentenceHelp key={selection.nonce} selection={selection} />}

        {others.map((entry, index) => (
          <Entry key={`${entry.term}-${entry.reading}-${index}`} entry={entry} lang={lang} fitting={fitting} />
        ))}

        {result && result.contexts.length > 0 && (
          <section>
            <h3 className="mb-1.5 text-[11px] font-semibold tracking-[0.08em] text-ink-3 uppercase">Your saved sentences</h3>
            <ul className="flex flex-col gap-1.5">
              {result.contexts.map((c) => (
                <li key={c.id} lang={lang} className="well rounded-lg px-3 py-2 text-sm text-ink-2">
                  {c.sentence}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </>
  );
  if (phone) {
    return (
      <BottomSheet open onClose={close} label="Word lookup" modal={false} sheetRef={sheet} peek={selection.nonce}>
        {body}
      </BottomSheet>
    );
  }
  return (
    <aside
      ref={sheet}
      aria-label="Word lookup"
      className="anim-panel fixed top-4 right-4 bottom-4 z-40 flex w-[380px] flex-col overflow-hidden rounded-3xl border border-white/16 bg-[#121726]/95 shadow-[0_24px_48px_rgb(0_0_0/0.45)] backdrop-blur-xl"
    >
      {body}
    </aside>
  );
}

/** The lowest edge of what stays on top of the page (the app bar, a video): a word under it isn't in sight. */
function topEdge(): number {
  return [...document.querySelectorAll<HTMLElement>(".phone-bar, .phone-video")]
    .filter((el) => getComputedStyle(el).position === "sticky")
    .map((el) => el.getBoundingClientRect())
    .reduce((edge, box) => (box.top <= edge + 1 ? Math.max(edge, box.bottom) : edge), 0);
}

/** How long after a word is tapped the sheet still moves it into sight as it grows (results and AI text load later). */
const FOLLOW_MS = 4000;

/**
 * On a phone the panel is a sheet over the lower part of the screen, which hid the word you tapped when it sat low.
 * Moves the word above the sheet: first in the box that scrolls it (a transcript), then the page, which gets room
 * at the bottom while the sheet is open so a word near the end can come up too. Returns the clean-up.
 */
function keepWordInSight(panel: HTMLElement): (() => void) | undefined {
  if (!panel.classList.contains("sheet")) return undefined; // a side panel there, beside the text
  const until = Date.now() + FOLLOW_MS;
  const body = document.body;
  const place = () => {
    body.style.paddingBottom = `${panel.offsetHeight}px`;
    if (panel.dataset.tall) return; // you pulled it up to read it: the page stays where it is
    if (Date.now() > until || panel.getAnimations().some((a) => a.playState === "running")) return;
    const word = [...document.querySelectorAll<HTMLElement>("[data-lookup-word]")].find((w) => w.getClientRects().length > 0);
    if (!word) return;
    const sheetTop = panel.getBoundingClientRect().top; // measured once it has slid in (no animation running)
    const margin = topEdge() + 16;
    // the boxes that scroll the word themselves (a transcript), innermost first
    const boxes: HTMLElement[] = [];
    for (let el = word.parentElement; el && el !== body; el = el.parentElement) {
      const overflow = getComputedStyle(el).overflowY;
      if ((overflow === "auto" || overflow === "scroll") && el.scrollHeight > el.clientHeight) boxes.push(el);
    }
    const inside = (el: HTMLElement) => {
      const [w, b] = [word.getBoundingClientRect(), el.getBoundingClientRect()];
      return w.top >= b.top && w.bottom <= b.bottom;
    };
    const now = word.getBoundingClientRect();
    if (now.top >= margin && now.bottom <= sheetTop - margin && boxes.every(inside)) return; // in sight
    // in its box the word goes a line below the box's top (keeping the line before it), then the page moves it into
    // sight, its top halfway down the space above the sheet
    for (const el of boxes) {
      const want = word.getBoundingClientRect().top - (el.getBoundingClientRect().top + Math.min(40, el.clientHeight / 4));
      el.scrollTop += Math.max(-el.scrollTop, Math.min(el.scrollHeight - el.clientHeight - el.scrollTop, want));
    }
    const box = word.getBoundingClientRect();
    const delta = box.top - Math.max(margin, (margin + sheetTop - box.height) / 2);
    if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: "smooth" });
  };
  const watcher = new ResizeObserver(place);
  watcher.observe(panel);
  const settled = () => place();
  panel.addEventListener("animationend", settled);
  return () => {
    watcher.disconnect();
    panel.removeEventListener("animationend", settled);
    body.style.paddingBottom = "";
  };
}

const isPhrase = ({ token, line }: Selection) => {
  const span = line && spanOf(line.tokens, token);
  return Boolean(span && span[0] !== span[1]);
};

/** One entry of a dictionary: the word, its kind and its first meanings. */
function Entry({ entry, lang, fitting }: { entry: DictEntry; lang: string; fitting: string | null }) {
  return (
    <section className="well rounded-xl p-3" aria-label={`Dictionary: ${entry.term}`}>
      <div className="mb-1.5 flex flex-wrap items-baseline gap-2">
        <span lang={lang} className="font-semibold">
          {entry.term}
        </span>
        {entry.reading && <span className="text-sm text-ink-2">{entry.reading}</span>}
        {entry.pos.slice(0, 3).map((p) => (
          <Chip key={p} className="px-2 py-0.5 text-[11px]">
            {p}
          </Chip>
        ))}
      </div>
      <ol className="list-decimal pl-5 text-sm leading-relaxed text-ink marker:text-ink-3 phone:text-[15px]">
        {entry.glosses.slice(0, 5).map((gloss) => (
          <li key={gloss} className={cx(fitting === gloss && "-mx-1 rounded bg-accent/15 px-1")}>
            {gloss}
            {fitting === gloss && <span className="ml-1.5 text-[11px] font-semibold text-accent">fits here</span>}
          </li>
        ))}
      </ol>
      {entry.note && <p className="mt-2 text-xs leading-relaxed text-ink-3">{entry.note}</p>}
      <p className="mt-2 text-[11px] text-ink-3">{entry.dictionary}</p>
    </section>
  );
}

/** Look up more than one word: take in the word before or after, or go back to fewer. */
function Widen({ selection }: { selection: Selection }) {
  const select = useLookupStore((s) => s.select);
  const { line, token } = selection;
  const span = line && spanOf(line.tokens, token);
  if (!line || !span) return null;
  const [from, to] = span;
  const pick = (a: number, b: number) => {
    const next = phraseOf(line.text, line.tokens, a, b);
    if (next) select({ ...selection, token: next, surface: line.text.slice(next.start, next.end) });
  };
  const before = wordBeside(line.tokens, from, -1);
  const after = wordBeside(line.tokens, to, 1);
  const word = (index: number) => line.text.slice(line.tokens[index].start, line.tokens[index].end);
  const chip = "press min-h-11 min-w-0 truncate rounded-full border border-white/14 px-3.5 text-[13px] font-semibold text-ink-2 hover:bg-white/8";
  if (before < 0 && after < 0 && from === to) return null;
  return (
    <div role="group" aria-label="Look up a phrase" className="flex gap-1.5">
      {before >= 0 && (
        <button type="button" onClick={() => pick(before, to)} aria-label={`Add the word before: ${word(before)}`} className={chip}>
          + <span lang={selection.lang}>{word(before)}</span> …
        </button>
      )}
      {after >= 0 && (
        <button type="button" onClick={() => pick(from, after)} aria-label={`Add the next word: ${word(after)}`} className={chip}>
          … + <span lang={selection.lang}>{word(after)}</span>
        </button>
      )}
      {from !== to && (
        <button type="button" onClick={() => pick(from, from)} className={cx(chip, "shrink-0")}>
          One word
        </button>
      )}
    </div>
  );
}

/** Up to this many words of a phrase are looked up one by one. */
const PHRASE_WORDS = 8;

/** The words of a phrase with their first meanings; a tap looks one up by itself. Not counted as lookups. */
function PhraseWords({ selection }: { selection: Selection }) {
  const select = useLookupStore((s) => s.select);
  const { line, token, lang } = selection;
  const words = (line?.tokens ?? []).filter((t) => t.word && t.start >= token.start && t.end <= token.end).slice(0, PHRASE_WORDS);
  const found = useQuery({
    queryKey: ["phrase-words", lang, words.map((w) => [w.lemma, w.pos])],
    queryFn: () =>
      Promise.all(
        words.map((w: AnnotatedToken) =>
          api
            .lookup({ lang, lemma: w.lemma, reading: w.reading, pos: w.pos, forms: w.forms, record: false, content_item_id: null })
            .then((r) => shortMeaning(r.entries, w.pos, w.reading) ?? r.compound?.map((c) => c.term).join(" + ") ?? null, () => null),
        ),
      ),
    staleTime: Infinity,
    retry: false,
  });
  if (!line) return null;
  return (
    <section className="well rounded-xl px-1 py-1.5" aria-label="Its words">
      <ul>
        {words.map((w, n) => (
          <li key={w.start}>
            <button
              type="button"
              onClick={() => select({ ...selection, token: w, surface: line.text.slice(w.start, w.end) })}
              className="press flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm hover:bg-white/6"
            >
              <span lang={lang} className="shrink-0 font-semibold">
                {line.text.slice(w.start, w.end)}
              </span>
              <span className="line-clamp-2 min-w-0 text-ink-2">{found.isPending ? "…" : (found.data?.[n] ?? "no entry")}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The AI's answer about a word in its sentence (automatic, cached): asked once for the two places that show it. */
function useGloss(selection: Selection) {
  const { lang, sentence, surface, token, nonce } = selection;
  const enabled = useAiStatus().data?.context.enabled ?? false;
  // a phrase is grown a word at a time: it's asked about once you stop, not at every word
  const phrase = isPhrase(selection);
  const [settled, setSettled] = useState<number | null>(null);
  useEffect(() => {
    if (!phrase) return;
    const timer = window.setTimeout(() => setSettled(nonce), 900);
    return () => window.clearTimeout(timer);
  }, [phrase, nonce]);
  const gloss = useQuery({
    queryKey: ["ai-gloss", lang, sentence, surface, token.lemma],
    queryFn: () => api.aiGloss({ lang, sentence, surface, lemma: token.lemma, pos: token.pos, reading: token.reading }),
    enabled: enabled && Boolean(sentence) && (!phrase || settled === nonce),
    staleTime: Infinity,
    retry: false,
  });
  return { enabled, gloss };
}

/** What the word means right here, when AI explanations are on. */
function MeaningHere({ selection, onFittingSense }: { selection: Selection; onFittingSense: (gloss: string | null) => void }) {
  const { enabled, gloss } = useGloss(selection);
  useEffect(() => {
    onFittingSense(gloss.data?.fitting_sense ?? null);
  }, [gloss.data, onFittingSense]);
  if (!enabled || gloss.isError) return null; // what went wrong stands with the sentence, not before the dictionary
  if (gloss.isPending) return <p className="text-sm text-ink-3">Working out the meaning here…</p>;
  return (
    <div>
      <p className="text-sm phone:text-base">
        <span className="text-ink-3">Here: </span>
        <span className="font-medium text-ink">{gloss.data.meaning}</span>
      </p>
      {gloss.data.note && <p className="mt-1 text-xs leading-relaxed text-ink-2 phone:text-[13px]">{gloss.data.note}</p>}
    </div>
  );
}

/** "In this sentence": hear it, copy it, its translation and its grammar on request. */
function SentenceHelp({ selection }: { selection: Selection }) {
  const { lang, sentence } = selection;
  const status = useAiStatus().data;
  const { gloss } = useGloss(selection);
  const showToast = useUi((s) => s.showToast);
  const [showTranslation, setShowTranslation] = useState(false);
  const grammar = useMutation({ mutationFn: () => api.aiGrammar(lang, sentence) });
  const translation = gloss.data?.translation || grammar.data?.translation;
  const offReason = status && !status.context.enabled ? status.context.reason : null;
  const small = "inline-flex min-h-8 items-center gap-1 rounded-lg px-2 text-xs text-ink-2 hover:bg-white/8 hover:text-ink phone:min-h-11 phone:px-3 phone:text-[13px]";
  const ask = "rounded-lg border border-white/14 px-2.5 py-1.5 text-xs font-semibold text-ink-2 hover:bg-white/8 disabled:opacity-60 phone:min-h-11 phone:rounded-full phone:px-4 phone:text-[13px]";
  return (
    <section className="rounded-xl border border-white/10 p-3" aria-label="In this sentence">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h3 className="text-[11px] font-semibold tracking-[0.08em] text-ink-3 uppercase">In this sentence</h3>
        <span className="flex">
          <button
            type="button"
            onClick={() =>
              void navigator.clipboard.writeText(sentence).then(
                () => showToast("Sentence copied."),
                () => showToast("Couldn't copy it."),
              )
            }
            className={small}
            aria-label="Copy the sentence"
          >
            Copy
          </button>
          {canSpeak() && (
            <button type="button" onClick={() => speak(sentence, lang)} className={small} aria-label="Play the sentence">
              <Icon name="playSolid" size={16} /> Play
            </button>
          )}
        </span>
      </div>
      <p lang={lang} className="text-sm leading-relaxed text-ink-2 phone:text-[15px]">
        {sentence}
      </p>

      {!status ? null : offReason ? (
        <p className="mt-2 text-[11px] leading-relaxed text-ink-3">
          AI explanations are off ({offReason}). To turn them on, add your own key under Settings, AI explanations.
        </p>
      ) : (
        <div className="mt-3 flex flex-col gap-2.5">
          <div className="flex flex-wrap gap-1.5">
            {translation && (
              <button type="button" onClick={() => setShowTranslation((v) => !v)} aria-expanded={showTranslation} className={ask}>
                {showTranslation ? "Hide translation" : "Show translation"}
              </button>
            )}
            {!grammar.data && (
              <button type="button" disabled={grammar.isPending} onClick={() => grammar.mutate()} className={ask}>
                {grammar.isPending ? "Breaking it down…" : "Break down the grammar"}
              </button>
            )}
          </div>
          {gloss.isError && (
            <p title={gloss.error.message} className="line-clamp-2 text-xs text-red-200">
              {gloss.error.message}
            </p>
          )}
          {showTranslation && translation && <p className="text-sm leading-relaxed text-ink-2 italic">{translation}</p>}
          {grammar.isError && <p className="text-xs text-red-200">{grammar.error.message}</p>}
          {grammar.data && <GrammarView lang={lang} data={grammar.data} />}
        </div>
      )}
    </section>
  );
}

function GrammarView({ lang, data }: { lang: string; data: GrammarBreakdown }) {
  return (
    <div className="flex flex-col gap-2.5 border-t border-white/8 pt-2.5">
      {data.parts.length > 0 && (
        <ol className="flex flex-wrap gap-1.5" aria-label="Sentence parts">
          {data.parts.map((part, index) => (
            <li key={`${part.text}-${index}`} className="rounded-lg bg-white/6 px-2 py-1">
              <span lang={lang} className="block text-sm font-semibold">
                {part.text}
              </span>
              <span className="block text-[11px] text-ink-2">{part.gloss}</span>
              {part.role && <span className="block text-[10px] tracking-wide text-ink-3 uppercase">{part.role}</span>}
            </li>
          ))}
        </ol>
      )}
      {data.literal && <p className="text-xs text-ink-3">Literally: {data.literal}</p>}
      {data.points.map((point) => (
        <div key={point.name} className="well rounded-lg p-2.5">
          <div className="flex flex-wrap items-center gap-1.5 text-sm font-semibold">
            {point.name}
            {point.level && <Chip className="px-1.5 py-0 text-[10px]">{point.level}</Chip>}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-ink-2">{point.explanation}</p>
        </div>
      ))}
    </div>
  );
}

/** One line on where the word stands and what moves it next (never a review date: it comes back in what you watch). */
function WordStanding({ id, status }: { id: number | undefined; status: WordStatus }) {
  const progress = useWordProgress(id, status);
  if (!progress.data) return null;
  return <p className="text-xs leading-relaxed text-ink-2">{progress.data.message}</p>;
}

/** The phone keeps its own dictionaries: the missing one is a tap away, right where it's missed. */
function DownloadHere({ lang }: { lang: string }) {
  const [state, setState] = useState<{ status: string; progress: number; message: string; error: string | null } | null>(null);
  useEffect(() => {
    let stop: (() => void) | undefined;
    let gone = false;
    void import("../local/langstore").then((m) => {
      if (gone) return;
      const read = () => setState(m.installState(lang) ?? null);
      read();
      stop = m.subscribe(read);
    });
    return () => {
      gone = true;
      stop?.();
    };
  }, [lang]);
  if (state?.status === "running") return <>Downloading the dictionary ({Math.round(state.progress * 100)}%). Look the word up again once it's done.</>;
  if (state?.status === "done") return <>The dictionary is ready. Tap the word again to look it up.</>;
  return (
    <span className="flex flex-col items-start gap-2">
      <span>{state?.error ?? "This phone has no dictionary for this language yet. It's downloaded once, then works with no connection."}</span>
      <Button variant="primary" onClick={() => void import("../local/langstore").then((m) => m.installDictionary(lang))}>
        Download the dictionary
      </Button>
    </span>
  );
}
