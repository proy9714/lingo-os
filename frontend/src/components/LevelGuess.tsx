import { useState } from "react";

import { useSetLevel } from "../api/hooks";
import type { LevelGuess } from "../api/types";
import { useUi } from "../state/ui";
import { LevelChips, levelChoices } from "./StartingPoint";
import { Button } from "./ui";

/** "A2 to B1", or "around B1" when both ends of the range fall in one band. Japanese shows JLPT, its own scale. */
export function levelRange(guess: LevelGuess): string {
  const [low, high] = guess.alt ? [guess.alt_low, guess.alt_high] : [guess.level_low, guess.level_high];
  const mid = guess.alt ?? guess.level;
  if (!low || !high || low === high) return mid || low || high ? `Around ${mid ?? low ?? high}` : "Just starting";
  return `${low} to ${high}`;
}

export function howSure(confidence: number): string {
  return confidence < 0.3 ? "a rough guess" : confidence < 0.5 ? "fairly sure" : "quite sure";
}

function basis(guess: LevelGuess): string {
  const n = guess.items_used;
  if (n > 0) {
    const rated = guess.items_rated ? `, ${guess.items_rated} of them rated by you` : "";
    return `Worked out from ${n} ${n === 1 ? "thing" : "things"} you watched or read comfortably${rated}.`;
  }
  if (guess.start_kind === "hours" || !guess.start_label) return "From your hours so far. It gets better as you finish and rate things.";
  const since = guess.hours_since ? ` and the ${guess.hours_since} h you've done since` : "";
  const start = guess.start_kind === "level" ? `the level you started at (${guess.start_label})` : guess.start_label;
  return `From ${start}${since}. It moves on as you finish and rate things.`;
}

/** The app's best guess of your level: a range, how sure it is and what it rests on. Nothing to set: it follows you. */
export function LevelGuessBody({ guess }: { guess: LevelGuess | null }) {
  if (!guess) return <p className="text-sm text-ink-2">No estimate yet. Watch, listen or read something and it appears here.</p>;
  return (
    <div>
      <p className="text-3xl font-bold tracking-tight">{levelRange(guess)}</p>
      <p className="mt-1 text-sm text-ink-2">
        {guess.words_low.toLocaleString("en")}–{guess.words_high.toLocaleString("en")} words
        {guess.alt && guess.level && ` · about ${guess.level}`}
      </p>
      <div className="mt-3 flex items-center gap-3">
        <div aria-hidden="true" className="h-1.5 w-28 overflow-hidden rounded-full bg-white/10">
          <div className="h-full rounded-full bg-accent" style={{ width: `${Math.round(guess.confidence * 100)}%` }} />
        </div>
        <span className="text-xs text-ink-2">
          {howSure(guess.confidence)} ({Math.round(guess.confidence * 100)}%)
        </span>
      </div>
      <p className="mt-3 text-sm leading-relaxed text-ink-3">{basis(guess)} The app keeps this up to date by itself.</p>
    </div>
  );
}

/** A new learner says where they are, once: pick, then confirm, since it can't be changed afterwards. */
export function ChooseLevel({ lang, languageName }: { lang: string; languageName: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const save = useSetLevel();
  const showToast = useUi((s) => s.showToast);
  const choice = levelChoices(lang).find(([id]) => id === picked);
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm leading-relaxed text-ink-2">
        Pick the closest one so the first suggestions fit. You choose this once: from then on the app works out your {languageName} level
        from what you're comfortable with.
      </p>
      <LevelChips lang={lang} value={picked} disabled={save.isPending} onChange={setPicked} />
      {choice && <p className="text-sm text-ink">{choice[2]}</p>}
      <Button
        variant="primary"
        className="self-start"
        disabled={!picked || save.isPending}
        onClick={() => picked && save.mutate({ code: lang, level: picked }, { onSuccess: () => showToast("Saved. Suggestions now start from there.") })}
      >
        {save.isPending ? "Saving…" : choice ? `Start at ${choice[1] === "New to it" ? "the beginning" : choice[1]}` : "Start here"}
      </Button>
      {save.isError && <p role="alert" className="text-sm text-red-200">{save.error.message}</p>}
    </div>
  );
}
