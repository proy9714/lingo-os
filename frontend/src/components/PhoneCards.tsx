// Suggestions on a phone: a large picture, then the title and one line about it, with two buttons you can hit with a
// thumb: × hides it at once (with Undo), ⋮ opens everything else you can do with it.
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { useLater, useMarkWatched } from "../api/hooks";
import type { UpNextPick } from "../api/types";
import { useHide } from "../lib/dismiss";
import { displayTitle } from "../lib/nav";
import { useSeen } from "../lib/seen";
import { useUi } from "../state/ui";
import { BottomSheet, SheetAction } from "./BottomSheet";
import { BANDS, laterList, lengthLabel, Picture, reasonLine, targetOf, VarietyTags } from "./cards";
import { Icon } from "./Icon";
import { cx } from "./ui";

const LEVEL_TONE: Record<string, string> = {
  too_easy: "text-ink-2",
  comfortable: "text-good",
  i_plus_1: "text-accent",
  stretch: "text-warn",
  too_hard: "text-red-300",
};

const started = (pick: UpNextPick) => (pick.progress ?? 0) > 0.02 && (pick.progress ?? 0) < 0.9;

function Meta({ pick, className }: { pick: UpNextPick; className?: string }) {
  const band = pick.band ? BANDS[pick.band] : null;
  const known = pick.coverage !== null && !pick.estimated ? `${Math.round(pick.coverage * 100)}% known` : null;
  return (
    <p className={cx("line-clamp-2 text-[13px] leading-snug text-ink-3", className)}>
      {pick.site || pick.creator}
      {band && (
        <>
          {(pick.site || pick.creator) && " · "}
          <span className={cx("font-medium", LEVEL_TONE[pick.band as string])}>
            {pick.estimated && "≈ "}
            {band.label}
          </span>
        </>
      )}
      {known && ` · ${known}`}
    </p>
  );
}

function Still({ pick, className, size }: { pick: UpNextPick; className?: string; size?: "mq" | "hq" | "maxres" }) {
  const length = lengthLabel(pick);
  return (
    <div className={cx("relative overflow-hidden bg-black/40", className)}>
      <Picture pick={pick} size={size} />
      {length && <span className="absolute right-1.5 bottom-1.5 rounded-md bg-black/80 px-1.5 py-0.5 text-xs font-medium">{length}</span>}
      {started(pick) && (
        <div className="absolute inset-x-0 bottom-0 h-1 bg-black/60">
          <div className="h-full bg-accent" style={{ width: `${(pick.progress ?? 0) * 100}%` }} />
        </div>
      )}
    </div>
  );
}

// (what follows a tap hangs on the promise, not on mutate()'s own callbacks: those are dropped once the card has left
// the list, which is the first thing that happens, so the message and its Undo never showed)
function useActions(pick: UpNextPick) {
  const { hide } = useHide(pick);
  const mark = useMarkWatched();
  const later = useLater();
  const showToast = useUi((s) => s.showToast);
  return {
    hide: () => void hide(),
    done: () =>
      void mark.mutateAsync({ id: pick.id, watched: true }).then(
        () =>
          showToast(
            pick.kind === "video" ? "Moved to Watched." : pick.kind === "podcast" ? "Moved to Listened." : "Marked as read.",
            { label: "Undo", run: () => mark.mutate({ id: pick.id, watched: false }) },
            { itemId: pick.id, kind: pick.kind === "video" || pick.kind === "podcast" ? "video" : "text" },
          ),
        (error: Error) => showToast(`Couldn't mark it: ${error.message}`),
      ),
    save: () =>
      later.mutate(
        { id: pick.id, later: !pick.later },
        {
          onSuccess: () => showToast(pick.later ? `Removed from ${laterList(pick.kind)}.` : `Saved to ${laterList(pick.kind)}.`),
          onError: (error) => showToast(`Couldn't save it: ${error.message}`),
        },
      ),
  };
}

function CardButtons({ pick, row = false }: { pick: UpNextPick; row?: boolean }) {
  const [open, setOpen] = useState(false);
  const act = useActions(pick);
  const run = (what: () => void) => () => {
    setOpen(false);
    what();
  };
  const reason = reasonLine(pick);
  const icon = "press relative z-10 grid size-11 shrink-0 place-items-center rounded-full text-ink-3";
  return (
    <div className={cx("-mr-2 flex shrink-0", row ? "flex-col justify-center" : "-mt-1.5")}>
      <button type="button" className={icon} aria-label={`Not interested in ${pick.title}`} onClick={act.hide}>
        <Icon name="close" size={20} />
      </button>
      <button type="button" className={icon} aria-label={`More for ${pick.title}`} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <Icon name="dots" size={22} />
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} label={pick.title}>
        <div className="flex gap-4 px-5 pb-4">
          <Still pick={pick} className="aspect-video w-32 shrink-0 self-start rounded-xl" />
          <div className="min-w-0">
            <p className="line-clamp-2 font-medium">{displayTitle(pick.title)}</p>
            <Meta pick={pick} className="mt-1" />
          </div>
        </div>
        {(reason || pick.reach || pick.audience) && (
          <div className="mx-5 mb-2 rounded-2xl bg-white/6 px-4 py-3">
            <p className="text-[13px] font-medium text-ink-2">Why it's here</p>
            {reason && <p className="mt-0.5 text-sm text-ink">{reason}</p>}
            <VarietyTags pick={pick} />
          </div>
        )}
        <SheetAction icon="bookmark" active={Boolean(pick.later)} onClick={run(act.save)}>
          {pick.later ? `Remove from ${laterList(pick.kind)}` : `Save to ${laterList(pick.kind)}`}
        </SheetAction>
        {pick.kind !== "manga" && (
          <SheetAction icon="check" onClick={run(act.done)}>
            {pick.kind === "video" ? "Already watched" : pick.kind === "podcast" ? "Already heard" : "Already read"}
          </SheetAction>
        )}
        <SheetAction icon="hide" note="Never suggested again" onClick={run(act.hide)}>
          Not interested
        </SheetAction>
      </BottomSheet>
    </div>
  );
}

function TitleLink({ pick, className }: { pick: UpNextPick; className: string }) {
  return (
    <Link to={targetOf(pick)} params={{ itemId: String(pick.id) }} className={cx("outline-none after:absolute after:inset-0 after:content-['']", className)}>
      {displayTitle(pick.title)}
    </Link>
  );
}

/** The card of lists and carousels. */
export function PhonePickCard({ pick, className }: { pick: UpNextPick; className?: string }) {
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  return (
    <article ref={card} className={cx("relative active:opacity-80", className)}>
      <Still pick={pick} size="hq" className="aspect-video rounded-2xl" />
      <div className="flex gap-1 pt-2.5">
        <div className="min-w-0 flex-1">
          <TitleLink pick={pick} className="line-clamp-2 text-base leading-snug font-medium" />
          <Meta pick={pick} className="mt-1" />
        </div>
        <CardButtons pick={pick} />
      </div>
    </article>
  );
}

/** A line of a list: a small picture and its title. */
export function PhonePickRow({ pick }: { pick: UpNextPick }) {
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  return (
    <article ref={card} className="relative flex items-center gap-3 active:opacity-80">
      <Still pick={pick} className="aspect-video w-[38%] max-w-44 shrink-0 rounded-xl" />
      <div className="min-w-0 flex-1">
        <TitleLink pick={pick} className="line-clamp-2 text-[15px] leading-snug font-medium" />
        <Meta pick={pick} className="mt-1" />
      </div>
      <CardButtons pick={pick} row />
    </article>
  );
}

/** The first thing on Today: what to open now. */
export function PhoneFeatured({ pick }: { pick: UpNextPick }) {
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  const verb = started(pick) ? "Continue" : pick.kind === "video" ? "Watch" : pick.kind === "podcast" ? "Listen" : "Read";
  return (
    <article ref={card} className="hero-tint relative overflow-hidden rounded-[28px]">
      <Still pick={pick} size="maxres" className="aspect-video" />
      <div className="flex flex-col gap-4 p-5">
        <div className="flex gap-1">
          <div className="min-w-0 flex-1">
            <TitleLink pick={pick} className="line-clamp-3 text-xl leading-snug font-semibold" />
            <Meta pick={pick} className="mt-1.5 text-sm! text-ink-2" />
          </div>
          <CardButtons pick={pick} />
        </div>
        {/* the whole card opens it; this says so, in the place a thumb expects it */}
        <span aria-hidden="true" className="flex min-h-12 items-center justify-center gap-2 rounded-full bg-accent text-base font-semibold text-accent-ink">
          <Icon name={pick.kind === "reading" || pick.kind === "manga" ? "book" : pick.kind === "podcast" ? "headphones" : "play"} size={20} /> {verb}
        </span>
      </div>
    </article>
  );
}
