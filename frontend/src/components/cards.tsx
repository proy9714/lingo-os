import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";

import { useLater, useMarkWatched } from "../api/hooks";
import type { UpNextPick } from "../api/types";
import { useHide } from "../lib/dismiss";
import { displayTitle } from "../lib/nav";
import { useSeen } from "../lib/seen";
import { formatName, subjectName } from "../lib/topics";
import { useUi } from "../state/ui";
import { Icon } from "./Icon";
import { cx } from "./ui";
import { WhyThis } from "./WhyThis";
import { PhoneFeatured, PhonePickCard, PhonePickRow } from "./PhoneCards";
import { usePhoneLayout } from "../lib/layout";

/** How an item sits against your level, in plain words, with a colour. */
export const BANDS: Record<string, { label: string; tone: string; hint: string }> = {
  too_easy: { label: "Easy", tone: "bg-white/12 text-ink-2", hint: "You know nearly every word: relaxing, little to learn." },
  comfortable: { label: "Comfortable", tone: "bg-emerald-400/18 text-good", hint: "A few new words: easy to follow." },
  i_plus_1: { label: "Just right", tone: "bg-accent/20 text-accent", hint: "Mostly known, with enough new words to learn from." },
  stretch: { label: "Stretch", tone: "bg-orange-400/18 text-warn", hint: "Harder: you'll miss some of it, and learn a lot." },
  too_hard: { label: "Hard", tone: "bg-red-400/18 text-red-200", hint: "Too many unknown words to enjoy yet." },
};

export function LevelChip({
  band,
  coverage,
  className,
  estimated = false,
}: {
  band: string | null;
  coverage: number | null;
  className?: string;
  estimated?: boolean;
}) {
  const info = band ? BANDS[band] : null;
  if (!info && coverage === null) return null;
  return (
    <span
      title={
        estimated
          ? `${info?.hint ?? ""} Estimated from the channel's other videos; measured exactly when you open it or soon in the background.`
          : info?.hint
      }
      className={cx(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap backdrop-blur-md",
        info?.tone ?? "bg-white/12 text-ink-2",
        className,
      )}
    >
      {estimated && "≈ "}
      {info?.label}
      {coverage !== null && !estimated && <span className="font-medium opacity-80">· {Math.round(coverage * 100)}% known</span>}
      {estimated && <span className="font-medium opacity-80">· estimated</span>}
    </span>
  );
}

const READ_SPEED = 150; // words a minute for a learner, roughly

export function readingMinutes(words: number | null): number | null {
  return words ? Math.max(1, Math.round(words / READ_SPEED)) : null;
}

export function videoThumb(pick: Pick<UpNextPick, "source" | "external_id">, size: "mq" | "hq" | "maxres" = "mq"): string | null {
  return pick.source === "youtube" && pick.external_id ? `https://i.ytimg.com/vi/${pick.external_id}/${size}default.jpg` : null;
}

export function targetOf(pick: Pick<UpNextPick, "kind">): "/read/$itemId" | "/manga/$itemId" | "/watch/$itemId" | "/listen/$itemId" {
  if (pick.kind === "podcast") return "/listen/$itemId";
  return pick.kind === "reading" ? "/read/$itemId" : pick.kind === "manga" ? "/manga/$itemId" : "/watch/$itemId";
}

const TYPE_LABELS: Record<string, string> = { epub: "Book", pdf: "PDF", article: "Article", text: "Text", manga_volume: "Manga" };

function hue(seed: string): number {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

/** A cover for things without a picture: the site or author's name on a colour of its own. */
export function GeneratedCover({ pick, className }: { pick: UpNextPick; className?: string }) {
  const name = pick.site || pick.creator || TYPE_LABELS[pick.type] || "Text";
  const unnamed = !pick.site && !pick.creator; // your own text: its title is right below, so a sign instead of a name
  const h = hue(unnamed ? pick.title : name);
  return (
    <div
      aria-hidden="true"
      className={cx("flex h-full w-full flex-col justify-between p-3.5", className)}
      style={{ background: `linear-gradient(135deg, hsl(${h} 45% 30%), hsl(${(h + 50) % 360} 55% 16%))` }}
    >
      <span className="text-[10px] font-bold tracking-[0.14em] text-white/70 uppercase">{TYPE_LABELS[pick.type] ?? pick.type}</span>
      {unnamed ? (
        <Icon name={pick.kind === "podcast" ? "headphones" : pick.kind === "video" ? "play" : "book"} size={44} className="self-center text-white/80" />
      ) : (
        <span className="line-clamp-2 font-serif text-xl leading-tight font-semibold text-white/90">{name}</span>
      )}
      {unnamed && <span />}
    </div>
  );
}

export function Picture({ pick, size = "mq" }: { pick: UpNextPick; size?: "mq" | "hq" | "maxres" }) {
  const [failed, setFailed] = useState(0);
  const sources = [
    pick.kind === "video" ? videoThumb(pick, size) : pick.image,
    pick.kind === "video" && size === "maxres" ? videoThumb(pick, "hq") : null,
  ].filter((s): s is string => Boolean(s));
  const src = sources[failed];
  if (!src) return <GeneratedCover pick={pick} />;
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed((n) => n + 1)}
      className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]"
    />
  );
}

export function lengthLabel(pick: UpNextPick): string | null {
  if (pick.kind === "video" || pick.kind === "podcast") return pick.duration_sec ? `${Math.round(pick.duration_sec / 60)} min` : null;
  if (pick.kind === "manga") return null;
  const minutes = readingMinutes(pick.word_count);
  return minutes ? `${minutes} min read` : null;
}

/** Fade a card out before it leaves the list. Returns a way to undo the fade: call it once the change has settled. */
function leave(target: EventTarget): Promise<() => void> {
  const card = (target as HTMLElement).closest("article");
  if (!card || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return Promise.resolve(() => {});
  const animation = card.animate(
    [
      { opacity: 1, transform: "none" },
      { opacity: 0, transform: "scale(0.94)" },
    ],
    { duration: 220, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
  );
  // (never waits long: a phone that has paused animations must still hide the card)
  const done = animation.finished.then(() => undefined, () => undefined);
  const limit = new Promise<void>((resolve) => window.setTimeout(resolve, 300));
  return Promise.race([done, limit]).then(() => () => animation.cancel());
}

function DismissButton({ pick, className, labelled }: { pick: UpNextPick; className?: string; labelled?: boolean }) {
  const { hide, busy } = useHide(pick);
  return (
    <button
      type="button"
      onClick={async (event) => {
        const restore = await leave(event.currentTarget);
        await hide();
        // the card has left its list by now; if React reuses its element for the next item, it must not stay faded
        restore();
      }}
      disabled={busy}
      aria-label={labelled ? undefined : `Not interested in ${pick.title}`}
      title="Not interested: hide it"
      className={cx(
        "z-10 flex items-center justify-center text-white/85 backdrop-blur-md transition hover:text-white",
        labelled
          ? "min-h-11 rounded-xl bg-white/10 px-4 text-sm font-semibold hover:bg-white/16"
          : HOVER_ICON,
        className,
      )}
    >
      {labelled ? "Not interested" : "×"}
    </button>
  );
}

// a finger needs a bigger target than a mouse pointer (the size given by a card applies to a mouse only)
const HOVER_ICON =
  "size-8 rounded-full bg-black/60 text-base opacity-0 hover:bg-black/80 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:size-10";

/** "Already watched" (or read): it leaves the suggestions and joins your history, with an Undo. */
export function WatchedButton({ pick, className, labelled }: { pick: UpNextPick; className?: string; labelled?: boolean }) {
  const mark = useMarkWatched();
  const showToast = useUi((s) => s.showToast);
  const label = pick.kind === "video" ? "Already watched" : pick.kind === "podcast" ? "Already heard" : "Already read";
  return (
    <button
      type="button"
      onClick={async (event) => {
        const restore = await leave(event.currentTarget);
        await mark.mutateAsync({ id: pick.id, watched: true }).then(
          () =>
            showToast(
              pick.kind === "video" ? "Moved to Watched." : pick.kind === "podcast" ? "Moved to Listened." : "Marked as read.",
              { label: "Undo", run: () => mark.mutate({ id: pick.id, watched: false }) },
              { itemId: pick.id, kind: pick.kind === "video" || pick.kind === "podcast" ? "video" : "text" },
            ),
          (error: Error) => showToast(`Couldn't mark it: ${error.message}`),
        );
        restore(); // as for "Not interested": never leave a faded element behind
      }}
      disabled={mark.isPending}
      aria-label={labelled ? undefined : `${label}: ${pick.title}`}
      title={`${label}: take it off your suggestions`}
      className={cx(
        "z-10 flex items-center justify-center gap-1.5 text-white/85 backdrop-blur-md transition hover:text-white",
        labelled ? "min-h-11 rounded-xl bg-white/10 px-4 text-sm font-semibold hover:bg-white/16" : HOVER_ICON,
        className,
      )}
    >
      <Icon name="check" size={labelled ? 16 : 15} />
      {labelled && label}
    </button>
  );
}

export type LaterKind = "video" | "podcast" | "reading" | "manga";

/** Which "later" list an item goes to, in words. */
export function laterList(kind: LaterKind | string): string {
  return kind === "video" ? "Watch later" : kind === "podcast" ? "Listen later" : "Read later";
}

/** Save for later (watch, read or listen), or take it off that list; the bookmark is filled while it's saved. */
export function LaterButton({
  id,
  title,
  later,
  kind,
  variant = "icon",
  className,
}: {
  id: number;
  title: string;
  later: boolean;
  kind: LaterKind | string;
  variant?: "icon" | "labelled" | "plain";
  className?: string;
}) {
  const save = useLater();
  const showToast = useUi((s) => s.showToast);
  const list = laterList(kind);
  const toggle = (value: boolean, undo = true) =>
    save.mutate(
      { id, later: value },
      {
        onSuccess: () =>
          showToast(value ? `Saved to ${list}.` : `Removed from ${list}.`, undo ? { label: "Undo", run: () => toggle(!value, false) } : undefined),
        onError: (error) => showToast(`Couldn't save it: ${error.message}`),
      },
    );
  const label = later ? `Saved to ${list}` : list;
  return (
    <button
      type="button"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        toggle(!later);
      }}
      disabled={save.isPending}
      aria-pressed={later}
      aria-label={variant === "icon" ? `${later ? "Remove from" : "Save to"} ${list}: ${title}` : undefined}
      title={later ? `Saved: remove it from ${list}` : `Save it to ${list}`}
      className={cx(
        "z-10 flex items-center justify-center gap-1.5 transition",
        variant === "labelled"
          ? "min-h-11 rounded-xl bg-white/10 px-4 text-sm font-semibold text-white/85 backdrop-blur-md hover:bg-white/16 hover:text-white"
          : variant === "plain"
            ? "min-h-10 rounded-xl border border-white/14 px-3 text-sm font-semibold text-ink-2 hover:bg-white/8 hover:text-ink"
            : cx(HOVER_ICON, "text-white/85 backdrop-blur-md hover:text-white", later && "text-accent opacity-100!"),
        later && variant !== "icon" && "text-accent",
        className,
      )}
    >
      <Icon name="bookmark" size={variant === "icon" ? 15 : 16} className={later ? "fill-current" : undefined} />
      {variant !== "icon" && label}
    </button>
  );
}

/** The quick actions in a card's top-right corner, shown on hover (always on touch screens). */
function CardActions({ pick }: { pick: UpNextPick }) {
  return (
    <div className="absolute top-2 right-2 z-10 flex gap-1.5">
      <LaterButton id={pick.id} title={pick.title} later={Boolean(pick.later)} kind={pick.kind} />
      {pick.kind !== "manga" && <WatchedButton pick={pick} />}
      <DismissButton pick={pick} />
    </div>
  );
}

/** The card used in every suggestion grid and row: a big picture, the level, the title, why it was picked. */
export function PickCard(props: { pick: UpNextPick; className?: string }) {
  return usePhoneLayout() ? <PhonePickCard {...props} /> : <DeskPickCard {...props} />;
}

function DeskPickCard({ pick, className }: { pick: UpNextPick; className?: string }) {
  const length = lengthLabel(pick);
  const inProgress = (pick.progress ?? 0) > 0.02 && (pick.progress ?? 0) < 0.9;
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  return (
    <article
      ref={card}
      className={cx(
        "group relative flex h-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/[0.045] transition hover:-translate-y-0.5 hover:border-white/20 hover:bg-white/[0.08]",
        className,
      )}
    >
      <div className="relative aspect-video overflow-hidden bg-black/40">
        <Picture pick={pick} />
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-black/45 to-transparent" />
        <LevelChip band={pick.band} coverage={pick.coverage} estimated={pick.estimated} className="absolute top-2 left-2 bg-black/55" />
        {length && (
          <span className="absolute right-2 bottom-2 rounded-md bg-black/75 px-1.5 py-0.5 text-[11px] font-semibold">{length}</span>
        )}
        {inProgress && (
          <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
            <div className="h-full bg-accent" style={{ width: `${(pick.progress ?? 0) * 100}%` }} />
          </div>
        )}
      </div>
      <div className="flex flex-1 flex-col gap-1 p-3">
        <Link
          to={targetOf(pick)}
          params={{ itemId: String(pick.id) }}
          className="line-clamp-2 text-[15px] leading-snug font-semibold outline-none after:absolute after:inset-0 after:content-[''] focus-visible:underline"
        >
          {displayTitle(pick.title)}
        </Link>
        <p className="truncate text-xs text-ink-3">{pick.site || pick.creator || TYPE_LABELS[pick.type]}</p>
        <VarietyTags pick={pick} />
        <p className="mt-auto pt-1 text-xs leading-snug text-ink-2">{reasonLine(pick)}</p>
      </div>
      <CardActions pick={pick} />
    </article>
  );
}

/**
 * What kind of thing it is, so a varied list reads as varied: made for learners or for native speakers, its format and subject,
 * and whether it sits off your level on purpose (a challenge above it, or easy practice).
 */
export function VarietyTags({ pick }: { pick: UpNextPick }) {
  const tags: { text: string; hint: string; tone: string }[] = [];
  if (pick.reach === "challenge") {
    tags.push({ text: "Challenge", hint: "Above your level, shown on purpose: worth a try when you want to stretch", tone: "bg-amber-400/15 text-amber-200" });
  } else if (pick.reach === "easy") {
    tags.push({ text: "Easy practice", hint: "Below your level: relaxed listening or reading", tone: "bg-emerald-400/12 text-emerald-200" });
  }
  if (pick.audience === "native") {
    tags.push({ text: "Native", hint: "Made for native speakers", tone: "bg-white/8 text-ink-2" });
  } else if (pick.audience === "learner") {
    tags.push({ text: "For learners", hint: "Made for people learning the language", tone: "bg-white/8 text-ink-2" });
  }
  const format = pick.format ? formatName(pick.format) : null;
  if (format && !(format === "Lesson" && pick.audience === "learner")) {
    tags.push({ text: format, hint: "Format", tone: "bg-white/8 text-ink-2" });
  }
  if (pick.subject) tags.push({ text: subjectName(pick.subject), hint: "What it's about", tone: "bg-white/8 text-ink-2" });
  if (!tags.length) return null;
  return (
    <ul aria-label="About this suggestion" className="flex flex-wrap gap-1 pt-0.5">
      {tags.map((tag) => (
        <li key={tag.text} title={tag.hint} className={cx("rounded-full px-1.5 py-px text-[10.5px] font-semibold", tag.tone)}>
          {tag.text}
        </li>
      ))}
    </ul>
  );
}

export function reasonLine(pick: UpNextPick): string {
  // the % known and "estimated" are already on the picture
  const rest = pick.reasons.filter((r) => !r.endsWith("% known") && !r.startsWith("level estimated"));
  if (rest.length) return rest.join(" · ");
  if (pick.expected_unknown !== null) return `≈ ${Math.round(pick.expected_unknown)} new words`;
  return "";
}

/** The big card at the top of Today. */
export function FeaturedCard({ pick }: { pick: UpNextPick }) {
  return usePhoneLayout() ? <PhoneFeatured pick={pick} /> : <DeskFeatured pick={pick} />;
}

function DeskFeatured({ pick }: { pick: UpNextPick }) {
  const length = lengthLabel(pick);
  const verb = pick.kind === "video" ? "Watch now" : pick.kind === "podcast" ? "Listen now" : pick.kind === "manga" ? "Read the volume" : "Read now";
  const inProgress = (pick.progress ?? 0) > 0.02 && (pick.progress ?? 0) < 0.9;
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  return (
    <article ref={card} className="group relative isolate flex min-h-[320px] flex-col justify-end overflow-hidden rounded-[22px] border border-white/12 bg-black/40 md:min-h-[380px]">
      <div className="absolute inset-0 -z-10">
        <Picture pick={pick} size="maxres" />
      </div>
      <div aria-hidden="true" className="absolute inset-0 -z-10 bg-gradient-to-t from-[#05070d] via-[#05070d]/75 to-[#05070d]/10" />
      <div aria-hidden="true" className="absolute inset-0 -z-10 bg-gradient-to-r from-[#05070d]/80 via-[#05070d]/30 to-transparent" />
      <div className="flex flex-col gap-3 p-5 md:p-7">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-white/14 px-2.5 py-1 text-[11px] font-bold tracking-[0.12em] text-white/90 uppercase backdrop-blur-md">
            {inProgress ? "Continue" : "Top pick for you"}
          </span>
          <LevelChip band={pick.band} coverage={pick.coverage} estimated={pick.estimated} className="bg-black/50 text-xs" />
        </div>
        <h2 className="line-clamp-3 max-w-3xl text-2xl leading-tight font-bold text-white md:text-[32px]">{displayTitle(pick.title)}</h2>
        <p className="text-sm text-white/75">
          {[pick.site || pick.creator, length, ...pick.reasons.filter((r) => !r.endsWith("% known"))].filter(Boolean).join(" · ")}
        </p>
        <WhyThis explain={pick.explain} />
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <Link
            to={targetOf(pick)}
            params={{ itemId: String(pick.id) }}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl bg-accent px-5 text-sm font-bold text-accent-ink transition hover:brightness-110"
          >
            {(pick.kind === "video" || pick.kind === "podcast") && <Icon name="playSolid" size={18} className="inline" />} {verb}
          </Link>
          <LaterButton id={pick.id} title={pick.title} later={Boolean(pick.later)} kind={pick.kind} variant="labelled" />
          {pick.kind !== "manga" && <WatchedButton pick={pick} labelled />}
          <DismissButton pick={pick} labelled />
        </div>
      </div>
    </article>
  );
}

/** A compact row: thumbnail, title, level. Used beside the featured card. */
export function PickRow({ pick }: { pick: UpNextPick }) {
  return usePhoneLayout() ? <PhonePickRow pick={pick} /> : <DeskPickRow pick={pick} />;
}

function DeskPickRow({ pick }: { pick: UpNextPick }) {
  const length = lengthLabel(pick);
  const card = useRef<HTMLElement>(null);
  useSeen(card, pick.id);
  return (
    <article ref={card} className="group relative flex gap-3 rounded-2xl border border-white/8 bg-white/[0.04] p-2 transition hover:border-white/16 hover:bg-white/[0.08]">
      <div className="relative aspect-video w-[132px] shrink-0 overflow-hidden rounded-xl bg-black/40">
        <Picture pick={pick} />
        {length && <span className="absolute right-1 bottom-1 rounded bg-black/75 px-1 text-[10px] font-semibold">{length}</span>}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 pr-1">
        <Link
          to={targetOf(pick)}
          params={{ itemId: String(pick.id) }}
          className="line-clamp-2 text-sm leading-snug font-semibold outline-none after:absolute after:inset-0 after:content-[''] focus-visible:underline"
        >
          {displayTitle(pick.title)}
        </Link>
        <div className="flex min-w-0 items-center gap-2">
          <LevelChip band={pick.band} coverage={null} estimated={pick.estimated} />
          <span className="truncate text-xs text-ink-3">{pick.site || pick.creator}</span>
        </div>
      </div>
      <div className="absolute top-3 left-3 z-10 flex gap-1">
        <LaterButton id={pick.id} title={pick.title} later={Boolean(pick.later)} kind={pick.kind} className="size-7" />
        {pick.kind !== "manga" && <WatchedButton pick={pick} className="size-7" />}
        <DismissButton pick={pick} className="size-7" />
      </div>
    </article>
  );
}
