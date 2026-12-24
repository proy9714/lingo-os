import { EmptyMark } from "./EmptyMark";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";

import { useFeed, usePool, useTopUp } from "../api/hooks";
import type { LevelFilter, PoolStatus, UpNextPick } from "../api/types";
import { useStableOrder } from "../lib/stableOrder";
import { usePhoneLayout } from "../lib/layout";
import { useInfiniteList } from "../lib/useInfiniteList";
import { PickCard } from "./cards";
import { ListFooter } from "./ListFooter";
import { Button, ProgressBar, Skeleton, cx } from "./ui";
import { usesLocalCopy } from "../api/client";
import type { FeedShelf } from "../api/types";

const NOUN = { watch: "videos", listen: "episodes", read: "articles" } as const;

export function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

export function Spinner({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cx("inline-block size-3.5 animate-spin rounded-full border-2 border-current border-r-transparent", className)}
    />
  );
}

/** The app bar badge while new content is being looked for in the background. */
export function SearchPill({ pool }: { pool: PoolStatus | undefined }) {
  if (!pool?.searching) return null;
  const message = String(pool.job?.result?.message ?? "starting");
  return (
    <div
      role="status"
      title={`${pool.job?.kind === "verify_candidates" ? "Measuring the best new videos" : "Looking for new content at your level"}: ${message}`}
      className="flex min-h-10 items-center gap-2 rounded-xl bg-accent/14 px-3 text-xs font-semibold text-accent"
    >
      <Spinner />
      {/* a phone has no hover to show the title: a short word says what the percentage is */}
      <span className="sm:hidden">{pool.job?.kind === "verify_candidates" ? "Checking" : "Finding"}</span>
      <span className="hidden sm:inline">{pool.job?.kind === "verify_candidates" ? "Checking levels" : "Finding new content"}</span>
      <span className="tabular-nums">{Math.round((pool.job?.progress ?? 0) * 100)}%</span>
    </div>
  );
}

/** Dedupe across pages: a re-ranked item can move from one page to the next. */
function flatten(pages: { items: UpNextPick[] }[] | undefined): UpNextPick[] {
  const seen = new Set<number>();
  const out: UpNextPick[] = [];
  for (const page of pages ?? []) {
    for (const item of page.items) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
  }
  return out;
}

export const GRID = "grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr))]";

/** A shelf's suggestions as an endless grid: more load as you scroll, more are found in the background. */
const LEVELS: { id: LevelFilter | undefined; label: string; hint: string }[] = [
  { id: undefined, label: "All", hint: "Everything suggested for you" },
  { id: "easy", label: "Easy", hint: "You know nearly every word" },
  { id: "right", label: "Just right", hint: "Mostly known, with enough new words to learn from" },
  { id: "hard", label: "Hard", hint: "A stretch: you'll miss some of it" },
];

/** Easy / Just right / Hard: which suggestions the grid shows. */
function LevelFilterBar({ value, onChange }: { value: LevelFilter | undefined; onChange: (v: LevelFilter | undefined) => void }) {
  return (
    <div role="group" aria-label="Filter by level" className="chip-row flex flex-wrap gap-1.5 px-1">
      {LEVELS.map((level) => (
        <button
          key={level.label}
          type="button"
          title={level.hint}
          aria-pressed={value === level.id}
          onClick={() => onChange(level.id)}
          className={cx(
            "min-h-8 rounded-full border px-3 text-xs font-semibold transition",
            value === level.id ? "border-accent/60 bg-accent/18 text-accent" : "border-white/12 text-ink-2 hover:bg-white/8",
          )}
        >
          {level.label}
        </button>
      ))}
    </div>
  );
}

export function SuggestionGrid({ lang, shelf }: { lang: string; shelf: FeedShelf }) {
  const [level, setLevel] = useState<LevelFilter | undefined>(undefined);
  const feed = useFeed(lang, shelf, level);
  const pool = usePool(lang);
  const topUp = useTopUp(lang);
  // New finds are appended; what you've already seen keeps its place (lib/stableOrder.ts).
  const items = useStableOrder(`grid:${lang}:${shelf}:${level ?? "all"}`, useMemo(() => flatten(feed.data?.pages), [feed.data]));
  const more = useInfiniteList(feed, items.length);
  const atEnd = feed.isSuccess && !feed.hasNextPage;

  // Reaching the end asks for more in the background (the API keeps to its cooldown).
  const askedAtEnd = useRef(false);
  useEffect(() => {
    // podcasts come from the shows you follow: nothing to search for at the end of that list
    if (atEnd && items.length > 0 && !askedAtEnd.current && shelf !== "listen" && !level) {
      askedAtEnd.current = true;
      topUp.mutate({ shelf, atEnd: true });
    }
  }, [atEnd, items.length, topUp, level]);

  if (feed.isError && !feed.data) {
    // only when nothing could be loaded at all; a later page failing keeps what's shown (ListFooter below)
    return (
      <div role="alert" className="flex flex-wrap items-center gap-3 rounded-2xl bg-red-500/10 p-4 text-sm text-red-200">
        <span className="min-w-0 flex-1">Could not load suggestions: {feed.error.message}</span>
        <Button variant="secondary" className="min-h-9 px-3" onClick={() => void feed.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  const total = feed.data?.pages[0]?.total ?? 0;
  const estimated = feed.data?.pages[0]?.estimated ?? 0;
  return (
    <div className="flex flex-col gap-5">
      <LevelFilterBar value={level} onChange={setLevel} />
      {!feed.isPending && total === 0 && level && (
        <p className="px-1 text-sm text-ink-3">Nothing {LEVELS.find((l) => l.id === level)?.label.toLowerCase()} for you yet: try another level.</p>
      )}
      {!feed.isPending && total === 0 && !level && shelf === "listen" && (
        <p className="px-1 text-sm text-ink-3">
          {usesLocalCopy()
            ? "No episodes to suggest right now. New ones from the shows you follow show up here."
            : "No episodes to suggest yet: the episodes of the shows you follow show up here once their level is worked out."}
        </p>
      )}
      {total > 0 && (
        <p className="-mt-1 px-1 text-xs text-ink-3 phone:hidden">
          {total.toLocaleString("en")} {total === 1 ? NOUN[shelf].slice(0, -1) : NOUN[shelf]} for you, best first when you opened the page; new finds are added at the end
          {estimated > 0 &&
            ` · ${estimated.toLocaleString("en")} with a level estimated from their channel (marked ≈), checked in the background and when you open them`}
        </p>
      )}
      {feed.isPending ? (
        <ul className={cx(GRID, "phone:gap-6")} aria-label="Loading suggestions">
          {Array.from({ length: 8 }, (_, n) => (
            <li key={n}>
              <Skeleton className="aspect-[4/3.6] rounded-2xl" />
            </li>
          ))}
        </ul>
      ) : (
        items.length > 0 && (
          <ul className={cx(GRID, "phone:gap-6")}>
            {items.map((pick, n) => (
              <li key={pick.id} className="anim-in" style={{ "--i": n % 24 } as React.CSSProperties}>
                <PickCard pick={pick} />
              </li>
            ))}
            {feed.isFetchingNextPage &&
              Array.from({ length: 4 }, (_, n) => (
                <li key={`more-${n}`}>
                  <Skeleton className="aspect-[4/3.6] rounded-2xl" />
                </li>
              ))}
          </ul>
        )
      )}
      <div ref={more.sentinel} aria-hidden="true" />
      <ListFooter
        failed={more.failed}
        error={feed.error?.message}
        onRetry={more.retry}
        atEnd={atEnd && items.length > 0 && (shelf === "listen" || Boolean(level))}
        end={
          shelf === "listen"
            ? `That's every episode for now (${items.length}). Follow more shows to hear more.`
            : `That's all ${items.length} ${LEVELS.find((l) => l.id === level)?.label.toLowerCase()} ${NOUN[shelf]} for now.`
        }
      />
      {atEnd && shelf !== "listen" && !level && (
        <FeedEnd shelf={shelf} count={items.length} pool={pool.data} onFind={() => topUp.mutate({ force: true, shelf })} finding={topUp.isPending} error={topUp.error?.message} />
      )}
    </div>
  );
}

function FeedEnd({
  shelf,
  count,
  pool,
  onFind,
  finding,
  error,
}: {
  shelf: "watch" | "read";
  count: number;
  pool: PoolStatus | undefined;
  onFind: () => void;
  finding: boolean;
  /** why the last "Find more now" failed (a phone with no computer in reach), shown instead of nothing happening */
  error?: string;
}) {
  const noun = NOUN[shelf];
  if (pool?.searching) {
    const message = String(pool.job?.result?.message ?? "starting");
    return (
      <div role="status" className="rounded-2xl border border-accent/25 bg-accent/[0.07] p-5">
        <div className="flex items-center gap-2.5 font-semibold text-accent">
          <Spinner /> Looking for more {noun} at your level…
        </div>
        <p className="mt-1.5 text-sm text-ink-2">
          This runs in the background: keep browsing or watching. New finds join the list as they're found.
        </p>
        <div className="mt-3 max-w-md">
          <ProgressBar value={pool.job?.progress ?? 0} label="Search progress" />
          <p className="mt-1.5 truncate text-xs text-ink-3">{message}</p>
        </div>
      </div>
    );
  }
  return (
    <div className={cx("rounded-2xl border border-white/10 bg-white/[0.035] p-5", count === 0 && "py-10 text-center phone:border-0 phone:bg-transparent")}>
      {count === 0 && <EmptyMark icon={shelf === "watch" ? "play" : "book"} />}
      <p className="font-semibold">
        {count === 0 ? `No ${noun} to suggest yet` : `That's all ${count} suggested ${noun} for now`}
      </p>
      <p className={cx("mt-1.5 max-w-2xl text-sm text-ink-2", count === 0 && "mx-auto")}>
        {shelf === "watch"
          ? "Suggestions never include videos you've watched (here or in your Immersion Tracker history). "
          : "Articles come from the web: the sites under Settings → New content, the day's news and Wikipedia. Those near your level come first. "}
        New ones are looked for automatically in the background when this list runs low
        {pool?.waiting_for_wifi ? ", on Wi-Fi (on mobile data only when you ask)" : ""}
        {pool?.last_search_at ? ` (last search ${relativeTime(pool.last_search_at)})` : ""}.
      </p>
      {pool?.youtube_refused && shelf === "watch" && (
        <p className="mt-2 text-xs text-warn">
          YouTube asked the last search to slow down, so video searches pause for a while (an hour at first, longer if it keeps asking). Articles aren't affected.
        </p>
      )}
      <div className={cx("mt-4 flex flex-wrap items-center gap-3", count === 0 && "justify-center")}>
        <Button variant="primary" disabled={finding} onClick={onFind}>
          Find more now
        </Button>
        <Link to="/help" hash="suggestions" className="text-sm font-semibold text-accent hover:underline">
          How suggestions work
        </Link>
      </div>
      {(error ?? (pool?.job?.status === "failed" ? pool.job.error : null)) && (
        <p role="alert" className="mt-3 text-sm text-warn">
          {error ?? pool?.job?.error}
        </p>
      )}
    </div>
  );
}

/** A horizontal row of suggestions for Today, with a link to the full shelf. */
export function SuggestionRow({
  title,
  subtitle,
  items,
  to,
  loading,
  empty,
}: {
  title: string;
  subtitle?: string;
  items: UpNextPick[];
  to?: "/watch" | "/read";
  loading: boolean;
  empty: React.ReactNode;
}) {
  const [scroller, setScroller] = useState<HTMLUListElement | null>(null);
  const scroll = (direction: number) => scroller?.scrollBy({ left: direction * scroller.clientWidth * 0.85, behavior: "smooth" });
  const phone = usePhoneLayout();
  const pages = useRowPages(scroller, items.length);
  return (
    <section aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2 px-1">
        <div>
          <h2 className="text-xl font-bold tracking-tight">{title}</h2>
          {subtitle && <p className="mt-0.5 text-sm text-ink-3 phone:hidden">{subtitle}</p>}
        </div>
        <div className="flex items-center gap-1.5">
          {items.length > 3 && (
            <>
              <button
                type="button"
                onClick={() => scroll(-1)}
                aria-label={`Scroll ${title} left`}
                className="hidden size-9 items-center justify-center rounded-full border border-white/12 text-ink-2 hover:bg-white/10 md:flex"
              >
                ‹
              </button>
              <button
                type="button"
                onClick={() => scroll(1)}
                aria-label={`Scroll ${title} right`}
                className="hidden size-9 items-center justify-center rounded-full border border-white/12 text-ink-2 hover:bg-white/10 md:flex"
              >
                ›
              </button>
            </>
          )}
          {to && (
            <Link to={to} className="ml-1 inline-flex min-h-9 items-center rounded-full px-3 text-sm font-semibold text-accent hover:bg-accent/10">
              See all
            </Link>
          )}
        </div>
      </div>
      {loading ? (
        <div className="flex gap-4 overflow-hidden">
          {Array.from({ length: 4 }, (_, n) => (
            <Skeleton key={n} className="aspect-[4/3.6] w-[280px] shrink-0 rounded-2xl" />
          ))}
        </div>
      ) : items.length === 0 ? (
        empty
      ) : (
        <div className="flex flex-col gap-2">
          <ul
            ref={setScroller}
            className="-mx-1 flex snap-x snap-mandatory gap-4 overflow-x-auto px-1 pb-1 phone:-mx-4 phone:scroll-px-4 phone:gap-3 phone:px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {items.map((pick, n) => (
              <li key={pick.id} className="anim-in w-[min(78vw,280px)] shrink-0 snap-start" style={{ "--i": n } as React.CSSProperties}>
                <PickCard pick={pick} />
              </li>
            ))}
          </ul>
          {pages.count > 1 && !phone && (
            <div className="flex items-center justify-center gap-1.5" role="group" aria-label={`${title}: pages`}>
              {Array.from({ length: pages.count }, (_, n) => (
                <button
                  key={n}
                  type="button"
                  aria-label={`Page ${n + 1} of ${pages.count}`}
                  aria-current={n === pages.current ? "true" : undefined}
                  onClick={() => pages.go(n)}
                  className="flex h-5 items-center px-0.5"
                >
                  <span
                    className={cx(
                      "block h-1.5 rounded-full transition-all duration-300",
                      n === pages.current ? "w-6 bg-accent" : "w-1.5 bg-white/25 hover:bg-white/45",
                    )}
                  />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** A horizontal row as pages of one screen width: how many, which one is showing, and a way to jump to one. */
function useRowPages(el: HTMLUListElement | null, itemCount: number) {
  const [state, setState] = useState({ count: 0, current: 0 });
  useEffect(() => {
    if (!el) return;
    const measure = () => {
      const count = el.clientWidth > 0 ? Math.ceil((el.scrollWidth - 2) / el.clientWidth) : 0;
      const max = el.scrollWidth - el.clientWidth;
      const current = max <= 0 ? 0 : Math.round((el.scrollLeft / max) * (count - 1));
      setState((s) => (s.count === count && s.current === current ? s : { count, current }));
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [el, itemCount]);
  const go = (page: number) => {
    if (!el || state.count < 2) return;
    el.scrollTo({ left: ((el.scrollWidth - el.clientWidth) * page) / (state.count - 1), behavior: "smooth" });
  };
  return { ...state, go };
}
