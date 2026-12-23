// What you want more of, less of or never, said by you. It counts from the first minute and always wins over what the
// app thinks it learned (backend services/preferences.py).
import { useState } from "react";

import { useInterests, useSetInterest, useSetSurprise, useTaste } from "../api/hooks";
import type { Interest, Surprise, Wish } from "../api/types";
import { formatsName, subjectName } from "../lib/topics";
import { useUi } from "../state/ui";
import { Icon } from "./Icon";
import { Button, LoadError, Panel, PanelTitle, Skeleton, cx } from "./ui";

const WISHES: { wish: Wish; label: string; tone: string }[] = [
  { wish: "more", label: "More", tone: "bg-accent text-accent-ink" },
  { wish: "less", label: "Less", tone: "bg-orange-400/25 text-warn" },
  { wish: "never", label: "Never", tone: "bg-red-400/25 text-red-200" },
];
const SURPRISES: { value: Surprise; label: string; hint: string }[] = [
  { value: "familiar", label: "Familiar", hint: "Mostly the channels and subjects you already like, with a few new ones." },
  { value: "balanced", label: "Balanced", hint: "What you like, mixed with new channels and subjects." },
  { value: "surprising", label: "Surprising", hint: "More variety, and new channels and subjects more often." },
];

function WishRow({ name, value, onChange }: { name: string; value: Wish | null; onChange: (wish: Wish | null) => void }) {
  return (
    <li className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1">
      <span className="text-sm phone:text-[15px]">{name}</span>
      <span role="group" aria-label={name} className="flex rounded-full bg-white/6 p-0.5">
        {WISHES.map(({ wish, label, tone }) => (
          <button
            key={wish}
            type="button"
            aria-pressed={value === wish}
            onClick={() => onChange(value === wish ? null : wish)}
            className={cx("min-h-9 rounded-full px-3 text-[13px] font-medium transition phone:min-h-10", value === wish ? tone : "text-ink-3 hover:text-ink")}
          >
            {label}
          </button>
        ))}
      </span>
    </li>
  );
}

/** Settings: subjects, kinds of content, channels you said something about, and how surprising the lists are. */
export function InterestsPanel({ lang }: { lang: string }) {
  const query = useInterests(lang);
  const save = useSetInterest(lang);
  const surprise = useSetSurprise(lang);
  const showToast = useUi((s) => s.showToast);
  if (query.isError && !query.data) {
    return (
      <Panel>
        <LoadError what="your interests" error={query.error} onRetry={() => void query.refetch()} />
      </Panel>
    );
  }
  if (!query.data) return <Skeleton className="h-96 rounded-[20px]" />;
  const { interests, subjects, formats } = query.data;
  const said = (kind: Interest["kind"], name: string) => interests.find((i) => i.kind === kind && i.name === name)?.wish ?? null;
  const set = (kind: Interest["kind"], name: string) => (wish: Wish | null) =>
    save.mutate({ kind, name, wish }, { onError: (error) => showToast(`Couldn't save that: ${error.message}`) });
  const channels = interests.filter((i) => i.kind === "channel");
  const heading = "mt-5 mb-1 text-sm font-semibold";
  return (
    <Panel id="interests" aria-labelledby="t-interests" className="scroll-mt-4">
      <PanelTitle id="t-interests">Your interests</PanelTitle>
      <p className="text-sm leading-relaxed text-ink-2">
        The suggestions learn from what you watch, read and skip. Say it here when you'd rather not wait: it counts at once. What you set to
        Never isn't suggested at all. {"Press a choice again to take it back."}
      </p>
      <h3 className={heading}>Familiar or surprising</h3>
      <div role="radiogroup" aria-label="Familiar or surprising" className="flex rounded-full bg-white/6 p-1">
        {SURPRISES.map((s) => (
          <button
            key={s.value}
            type="button"
            role="radio"
            aria-checked={query.data.surprise === s.value}
            onClick={() => surprise.mutate(s.value, { onError: (error) => showToast(`Couldn't save that: ${error.message}`) })}
            className={cx("min-h-10 flex-1 rounded-full px-2 text-sm font-medium transition", query.data.surprise === s.value ? "bg-accent text-accent-ink" : "text-ink-2 hover:text-ink")}
          >
            {s.label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-[13px] text-ink-3">{SURPRISES.find((s) => s.value === query.data.surprise)?.hint}</p>
      <h3 className={heading}>Subjects</h3>
      <ul className="divide-y divide-white/6">
        {subjects.map((name) => (
          <WishRow key={name} name={subjectName(name)} value={said("subject", name)} onChange={set("subject", name)} />
        ))}
      </ul>
      <h3 className={heading}>Kinds of content</h3>
      <ul className="divide-y divide-white/6">
        {formats.map((name) => (
          <WishRow key={name} name={formatsName(name)} value={said("format", name)} onChange={set("format", name)} />
        ))}
      </ul>
      <h3 className={heading}>Channels, shows and sites</h3>
      {channels.length === 0 ? (
        <p className="text-[13px] text-ink-3">None yet. To stop one, press × on something from it, then Why?</p>
      ) : (
        <ul className="divide-y divide-white/6">
          {channels.map((c) => (
            <WishRow key={c.name} name={c.name} value={c.wish} onChange={set("channel", c.name)} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

const ASKED = "lingo.interests.asked";
const wasAsked = () => {
  try {
    return window.localStorage.getItem(ASKED) === "1";
  } catch {
    return true; // storage unavailable: better never than every time
  }
};

/** Asked once of a new learner with nothing to go by yet, and easy to skip: a few subjects to start from. */
export function InterestsPrompt({ lang }: { lang: string }) {
  const [asked, setAsked] = useState(wasAsked);
  const signals = useTaste(lang).data?.signals;
  const query = useInterests(lang);
  const save = useSetInterest(lang);
  const showToast = useUi((s) => s.showToast);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  if (asked || signals !== 0 || !query.data || (query.data.interests.length > 0 && !saving)) return null;
  const onDone = () => {
    setAsked(true);
    try {
      window.localStorage.setItem(ASKED, "1");
    } catch {
      // asked again next time
    }
  };
  const toggle = (name: string) => {
    const next = new Set(picked);
    if (!next.delete(name)) next.add(name);
    setPicked(next);
  };
  const finish = async () => {
    setSaving(true);
    try {
      for (const name of picked) await save.mutateAsync({ kind: "subject", name, wish: "more" });
      showToast("Saved. You'll see more about these.");
      onDone();
    } catch (error) {
      showToast(`Couldn't save that: ${(error as Error).message}`);
      setSaving(false);
    }
  };
  return (
    <Panel className="glass-strong anim-in">
      <PanelTitle>What do you like?</PanelTitle>
      <p className="text-sm leading-relaxed text-ink-2">Pick a few, and your first suggestions lean that way. The app learns the rest from what you watch and read.</p>
      <div className="my-4 flex flex-wrap gap-2">
        {query.data.subjects.map((name) => (
          <button
            key={name}
            type="button"
            aria-pressed={picked.has(name)}
            onClick={() => toggle(name)}
            className={cx(
              "press inline-flex min-h-11 items-center gap-1.5 rounded-full px-4 text-sm font-medium",
              picked.has(name) ? "bg-accent text-accent-ink" : "border border-white/14 text-ink-2 hover:bg-white/8",
            )}
          >
            {picked.has(name) && <Icon name="check" size={16} />}
            {subjectName(name)}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={!picked.size || saving} onClick={() => void finish()}>
          {saving ? "Saving…" : "Done"}
        </Button>
        <Button variant="ghost" disabled={saving} onClick={onDone}>
          Skip
        </Button>
      </div>
    </Panel>
  );
}
