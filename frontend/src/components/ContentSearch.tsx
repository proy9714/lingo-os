import { usePhoneLayout } from "../lib/layout";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { ApiError, api } from "../api/client";
import type { SearchKind, SearchProvider, SearchResult, SearchState } from "../api/types";
import { formatDay, localDayOf } from "../lib/format";
import { displayTitle } from "../lib/nav";
import { useInfiniteList } from "../lib/useInfiniteList";
import { LevelChip, readingMinutes, videoThumb } from "./cards";
import { ListFooter } from "./ListFooter";
import { PlaylistPicture, SavePlaylistButton, isChannelLink, isChannelList, playlistIdFrom } from "./Playlists";
import { useFollowShow } from "./ShowsToTry";
import { GRID, Spinner } from "./Suggestions";
import { Button, Skeleton, Thumb, cx } from "./ui";

const RECENT_MAX = 6;

const recentKey = (lang: string, kind: string) => `lingo.search.recent.${kind}.${lang}`;

function readRecent(lang: string, kind: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(recentKey(lang, kind)) ?? "[]");
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function writeRecent(lang: string, kind: string, list: string[]): void {
  try {
    localStorage.setItem(recentKey(lang, kind), JSON.stringify(list.slice(0, RECENT_MAX)));
  } catch {
    // private mode: recent searches just aren't kept
  }
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/** The search on screen, kept in the address (?q=…&s=…&lang=…) like the page's tab, so Back from a result you opened,
 * and a reload, return to the results instead of the suggestions. A search in another language than the one you're
 * learning now (you switched since) isn't shown. */
function useShownSearch(lang: string) {
  const params = useSearch({ strict: false }) as { q?: unknown; s?: unknown; lang?: unknown };
  const navigate = useNavigate();
  const set = (next: { q?: string; s?: string; lang?: string }) =>
    void navigate({ to: ".", search: ((prev: Record<string, unknown>) => ({ ...prev, ...next })) as never, replace: true });
  const mine = params.lang === lang;
  return {
    q: mine && typeof params.q === "string" ? params.q : "",
    id: mine && typeof params.s === "string" ? params.s : null,
    stale: params.s !== undefined && !mine,
    show: (q: string, id: string) => set({ q, s: id, lang }),
    hide: () => set({ q: undefined, s: undefined, lang: undefined }),
  };
}

/** Whether search results are showing in place of the page's own lists (Watch, Read). */
export function useSearchShown(lang: string): boolean {
  return useShownSearch(lang).id !== null;
}

/**
 * Search YouTube (videos and whole playlists) and your library (Watch); the news, the sites you follow, Wikipedia, your
 * library and inside your texts (Read); or single episodes and shows (Podcasts), in the language you're learning. The places searched answer side by side and each one's results show the moment it answers, in the order
 * they came; each result's level is then checked in the background and filled in on its card. Nothing found is left
 * out: results that suit your level are marked, and "Best for you" puts them first. Scrolling on asks every place
 * for its next page (backend services/search.py; a phone out of its computer's reach searches itself:
 * local/web-search.ts).
 */
export function ContentSearch({ lang, languageName, kind }: { lang: string; languageName: string; kind: SearchKind }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const shown = useShownSearch(lang);
  const searchId = shown.id;
  const [query, setQuery] = useState(shown.q);
  const [recent, setRecent] = useState(() => readRecent(lang, kind));
  const start = useMutation({
    mutationFn: (q: string) => api.search(lang, kind, q),
    onSuccess: (state) => {
      qc.setQueryData(["search", state.id], state);
      shown.show(state.query, state.id);
    },
  });
  const results = useQuery({
    queryKey: ["search", searchId],
    queryFn: () => api.searchResults(searchId as string),
    enabled: Boolean(searchId),
    // quickly while places are still answering, slower while levels are being checked, then not at all
    refetchInterval: (q) => ((q.state.data?.running ?? 0) > 0 ? 600 : (q.state.data?.pending ?? 0) > 0 ? 1500 : false),
    retry: (count, error) => !(error instanceof ApiError && error.status === 404) && count < 3,
  });
  // back on a search the app no longer holds (it was restarted, or it's been a while): the same words find it again
  const expired = results.error instanceof ApiError && results.error.status === 404;
  useEffect(() => {
    if (shown.stale) shown.hide();
    else if (expired && shown.q && !start.isPending) start.mutate(shown.q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expired, shown.stale]);
  const openChannel = useMutation({
    mutationFn: (link: string) => api.openList(lang, link),
    onSuccess: ({ playlist_id }) => void navigate({ to: "/watch/playlist/$playlistId", params: { playlistId: playlist_id } }),
  });
  const run = (q: string) => {
    const clean = q.trim().replace(/\s+/g, " ");
    if (!clean) return;
    // a pasted playlist link opens that playlist (a link to a video in a playlist is searched like any other words)
    const playlistId = kind === "video" && !/[?&]v=|youtu\.be\//.test(clean) ? playlistIdFrom(clean) : null;
    if (playlistId) {
      void navigate({ to: "/watch/playlist/$playlistId", params: { playlistId } });
      return;
    }
    if (kind === "video" && isChannelLink(clean)) {
      openChannel.mutate(clean);
      return;
    }
    setQuery(clean);
    const next = [clean, ...recent.filter((r) => r.toLowerCase() !== clean.toLowerCase())].slice(0, RECENT_MAX);
    setRecent(next);
    writeRecent(lang, kind, next);
    start.mutate(clean);
  };
  const forget = (q: string) => {
    const next = recent.filter((r) => r !== q);
    setRecent(next);
    writeRecent(lang, kind, next);
  };
  const clear = () => {
    shown.hide();
    setQuery("");
    void qc.invalidateQueries({ queryKey: ["feed"] });
  };
  return (
    <div className="flex flex-col gap-4">
      <SearchBox
        lang={lang}
        kind={kind}
        languageName={languageName}
        query={query}
        onQuery={setQuery}
        onSearch={run}
        onClear={() => (searchId ? clear() : setQuery(""))}
        recent={recent}
        onForget={forget}
        busy={start.isPending || openChannel.isPending}
      />
      {(start.error ?? openChannel.error) && (
        <p role="alert" className="text-sm text-red-200">
          {(start.error ?? openChannel.error)?.message}
        </p>
      )}
      {kind !== "video" && !searchId && !start.isPending && (
        <p className="-mt-2 px-1 text-xs text-ink-3">
          Any topic, in {languageName} or English. Also: "an exact phrase",{" "}
          <span className="whitespace-nowrap">-word</span> to leave one out{kind === "article" && ", site:example.org for one site"}.
        </p>
      )}
      {start.isPending && <SkeletonGrid count={6} label="Searching" />}
      {results.isError && !results.data && !expired && (
        <p role="alert" className="text-sm text-red-200">
          {results.error.message}
        </p>
      )}
      {results.data && !start.isPending && (
        <Results key={results.data.id} lang={lang} state={results.data} languageName={languageName} onClear={clear} />
      )}
    </div>
  );
}

type Option = { text: string; recent: boolean };

/** The search field: suggestions as you type (like YouTube's), your recent searches when it's empty, full keyboard use. */
function SearchBox({
  lang,
  kind,
  languageName,
  query,
  onQuery,
  onSearch,
  onClear,
  recent,
  onForget,
  busy,
}: {
  lang: string;
  kind: SearchKind;
  languageName: string;
  query: string;
  onQuery: (q: string) => void;
  onSearch: (q: string) => void;
  onClear: () => void;
  recent: string[];
  onForget: (q: string) => void;
  busy: boolean;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const phone = usePhoneLayout();
  const typed = query.trim();
  const debounced = useDebounced(typed, 180);
  const suggestions = useQuery({
    queryKey: ["search-suggest", lang, kind, debounced.toLowerCase()],
    queryFn: () => api.searchSuggest(lang, kind, debounced),
    enabled: open && debounced.length >= 2,
    staleTime: 10 * 60_000,
    placeholderData: (previous) => previous,
  });
  const lower = typed.toLowerCase();
  const options: Option[] = typed
    ? [
        ...recent
          .filter((r) => r.toLowerCase().startsWith(lower) && r.toLowerCase() !== lower)
          .slice(0, 2)
          .map((text) => ({ text, recent: true })),
        ...(suggestions.data?.suggestions ?? [])
          .filter((s) => s.toLowerCase() !== lower && !recent.includes(s))
          .slice(0, 7)
          .map((text) => ({ text, recent: false })),
      ]
    : recent.map((text) => ({ text, recent: true }));
  const showList = open && options.length > 0;
  useEffect(() => setActive(-1), [typed, open]);

  const pick = (text: string) => {
    setOpen(false);
    input.current?.blur();
    onSearch(text);
  };
  const where = { video: "YouTube", article: "the web, Wikipedia and your texts", podcast: "podcast episodes and shows" }[kind];

  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        pick(active >= 0 && options[active] ? options[active].text : query);
      }}
      className="relative z-20 flex gap-2"
    >
      <div
        className={cx(
          // min-w-0: the field gives way to the Search button on a phone instead of pushing it off the screen
          "relative flex min-h-12 min-w-0 flex-1 items-center gap-2.5 rounded-2xl border bg-black/30 px-4 phone:rounded-[28px] phone:border-transparent phone:bg-surface transition-[border-color,box-shadow,background-color] duration-200",
          open
            ? "border-accent/60 bg-black/45 shadow-[0_0_0_4px_color-mix(in_oklab,var(--accent)_16%,transparent)]"
            : "border-white/12 hover:border-white/22",
          showList && "rounded-b-none",
        )}
      >
        {busy ? (
          <Spinner className="shrink-0" />
        ) : (
          <svg
            aria-hidden="true"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            className={cx("shrink-0 transition-colors", open ? "text-accent" : "text-ink-3")}
          >
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
        )}
        <input
          ref={input}
          type="text"
          role="combobox"
          aria-label={`Search ${where} in ${languageName}`}
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
          value={query}
          lang={lang}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            onQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && options.length) {
              e.preventDefault();
              setOpen(true);
              setActive((a) => (a + 1) % options.length);
            } else if (e.key === "ArrowUp" && options.length) {
              e.preventDefault();
              setActive((a) => (a <= 0 ? options.length - 1 : a - 1));
            } else if (e.key === "Escape") {
              if (showList) setOpen(false);
              else onClear();
            }
          }}
          placeholder={
            phone
              ? { video: "Search videos", article: "Search the web to read", podcast: "Search episodes and shows" }[kind]
              : `Search ${kind === "video" ? "YouTube videos and playlists" : where} in ${languageName}…`
          }
          className="focus-in-frame min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-3"
          enterKeyHint="search"
        />
        {query && (
          <button
            type="button"
            aria-label="Clear the search"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onClear();
              input.current?.focus();
            }}
            className="grid size-7 shrink-0 place-items-center rounded-full text-ink-3 phone:size-10 phone:-mr-2 transition hover:bg-white/10 hover:text-ink"
          >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        )}
        {showList && (
          <ul
            id={listId}
            role="listbox"
            aria-label={typed ? "Suggestions" : "Recent searches"}
            className="anim-fade absolute inset-x-[-1px] top-full max-h-80 overflow-y-auto rounded-b-2xl border border-t-white/8 border-accent/60 bg-surface py-1.5 shadow-2xl"
          >
            {options.map((option, n) => (
              <li
                key={`${option.recent}-${option.text}`}
                id={`${listId}-${n}`}
                role="option"
                aria-selected={n === active}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(n)}
                onClick={() => pick(option.text)}
                className={cx("group flex cursor-pointer items-center gap-3 px-4 py-2 text-[15px]", n === active && "bg-white/[0.08]")}
              >
                <span aria-hidden="true" className="shrink-0 text-ink-3">
                  {option.recent ? (
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="12" cy="12" r="9" />
                      <path d="M12 7v5l3 2" />
                    </svg>
                  ) : (
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <circle cx="11" cy="11" r="7" />
                      <path d="m20 20-3.5-3.5" />
                    </svg>
                  )}
                </span>
                <span lang={lang} className="min-w-0 flex-1 truncate">
                  <Highlight text={option.text} typed={typed} />
                </span>
                {option.recent && !typed && (
                  <button
                    type="button"
                    aria-label={`Remove ${option.text} from recent searches`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onForget(option.text);
                    }}
                    className="rounded px-1.5 text-xs text-ink-3 opacity-0 transition group-hover:opacity-100 hover:text-ink focus:opacity-100"
                  >
                    Remove
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Button type="submit" variant="primary" disabled={busy || !typed} className="min-h-12 px-5 phone:hidden">
        Search
      </Button>
    </form>
  );
}

/** The part you typed stays plain and the completion is bold, as in a search engine's suggestions. */
function Highlight({ text, typed }: { text: string; typed: string }) {
  if (typed && text.toLowerCase().startsWith(typed.toLowerCase())) {
    return (
      <>
        <span className="text-ink-2">{text.slice(0, typed.length)}</span>
        <strong className="font-semibold text-ink">{text.slice(typed.length)}</strong>
      </>
    );
  }
  return <>{text}</>;
}

function SkeletonGrid({ count, label }: { count: number; label?: string }) {
  return (
    <ul className={GRID} aria-label={label}>
      {Array.from({ length: count }, (_, n) => (
        <li key={n}>
          <Skeleton className="aspect-[4/3.6] rounded-2xl" />
        </li>
      ))}
    </ul>
  );
}

const STATE_NOTE: Record<SearchResult["state"], string | null> = {
  measuring: null,
  ready: null,
  unchecked: "Level not checked",
  no_captions: "No captions in the language",
  other_language: "Seems to be in another language",
  failed: "Couldn't be read here",
  playlist: null,
};

type Shown = "all" | "videos" | "playlists" | "episodes" | "shows";

const isShow = (r: SearchResult) => Boolean(r.feed_url) && !r.guid;

interface Filters { days: number; length: "any" | "short" | "medium" | "long"; mine: boolean }
const NO_FILTERS: Filters = { days: 0, length: "any", mine: false };
const FITTING = ["i_plus_1", "comfortable", "stretch"];

const minutesOf = (r: SearchResult): number | null => {
  const seconds = r.item?.duration_sec ?? r.duration_sec;
  return seconds ? seconds / 60 : readingMinutes(r.item?.word_count ?? null);
};

/** What a filter can't tell about a result (no date, no length, no level yet) leaves it out while the filter is on. */
function passes(r: SearchResult, f: Filters): boolean {
  if (f.days && !(r.published && Date.now() - Date.parse(r.published) <= f.days * 86_400_000)) return false;
  if (f.mine && !FITTING.includes(r.item?.band ?? r.level?.band ?? "")) return false;
  if (f.length === "any") return true;
  const minutes = minutesOf(r);
  if (!minutes) return false;
  return f.length === "short" ? minutes < 10 : f.length === "long" ? minutes > 30 : minutes >= 10 && minutes <= 30;
}

/** Newest first; what has no date comes after. */
const newestFirst = (a: SearchResult, b: SearchResult) => (b.published ?? "").localeCompare(a.published ?? "") || a.position - b.position;

function FilterBar({ filters, onChange }: { filters: Filters; onChange: (f: Filters) => void }) {
  const pill = (on: boolean) =>
    cx("min-h-8 shrink-0 rounded-full border bg-transparent px-3 text-xs! font-semibold phone:min-h-10", on ? "border-accent/60 bg-accent/18 text-accent" : "border-white/12 text-ink-2");
  return (
    <div role="group" aria-label="Filter the results" className="flex flex-wrap items-center gap-1.5 px-1 phone:-mx-1 phone:flex-nowrap phone:overflow-x-auto phone:[scrollbar-width:none]">
      <select aria-label="When it came out" value={filters.days} onChange={(e) => onChange({ ...filters, days: Number(e.target.value) })} className={pill(filters.days > 0)}>
        <option value={0}>Any date</option>
        <option value={7}>Past week</option>
        <option value={31}>Past month</option>
        <option value={366}>Past year</option>
      </select>
      <select aria-label="Length" value={filters.length} onChange={(e) => onChange({ ...filters, length: e.target.value as Filters["length"] })} className={pill(filters.length !== "any")}>
        <option value="any">Any length</option>
        <option value="short">Under 10 min</option>
        <option value="medium">10 to 30 min</option>
        <option value="long">Over 30 min</option>
      </select>
      <button type="button" aria-pressed={filters.mine} onClick={() => onChange({ ...filters, mine: !filters.mine })} className={pill(filters.mine)}>
        Near my level
      </button>
    </div>
  );
}

/**
 * "All", as on YouTube: the videos in their order with a playlist after every sixth (from the third); the rest of the
 * playlists show under "Playlists", and join "All" at the end once no more videos are coming. Cards already on screen
 * never move: a playlist only takes a place once the videos before it are there.
 */
function mixPlaylists(results: SearchResult[], videosComing: boolean): SearchResult[] {
  const videos = results.filter((r) => !r.playlist_id);
  const playlists = results.filter((r) => r.playlist_id);
  const out: SearchResult[] = [];
  let next = 0;
  videos.forEach((video, n) => {
    out.push(video);
    if (n % 6 === 2 && next < playlists.length) out.push(playlists[next++]);
  });
  return videosComing ? out : [...out, ...playlists.slice(next)];
}

/** "Best for you": checked and right for your level first, then by fit and taste, still-measuring ones last. */
function bestFirst(a: SearchResult, b: SearchResult): number {
  const rank = (r: SearchResult) => (r.rank ?? -1) + (r.pick ? 1 : 0);
  return rank(b) - rank(a) || a.position - b.position;
}

/**
 * Every result, in the order it arrived, never reshuffled under you: a result whose level is still being checked shows
 * at once and has its level filled in later; one that turns out to be off your level, in another language or without
 * captions stays where it is, marked, so nothing on screen jumps or disappears. "Best for you" sorts what's there now
 * by fit and taste; results that arrive later join at the end.
 */
function Results({
  lang,
  state,
  languageName,
  onClear,
}: {
  lang: string;
  state: SearchState;
  languageName: string;
  onClear: () => void;
}) {
  const qc = useQueryClient();
  const [sorted, setSorted] = useState<string[] | null>(null);
  const [type, setType] = useState<Shown>("all");
  const more = useMutation({
    mutationFn: () => api.searchMore(state.id),
    onSuccess: (next) => qc.setQueryData(["search", next.id], next),
  });
  const withMore = state.providers.filter((p) => p.more);
  // when only places that just failed have more, wait for Retry instead of asking them again and again
  const onlyFailed = withMore.length > 0 && withMore.every((p) => p.state === "failed");
  const pager = {
    hasNextPage: !state.exhausted,
    isFetchingNextPage: more.isPending || state.running > 0,
    isFetchNextPageError: more.isError || onlyFailed,
    fetchNextPage: () => more.mutateAsync(),
  };
  // re-armed whenever results arrive or a place finishes answering, so a short page loads the next one
  const scroll = useInfiniteList(pager, state.results.length * 16 + state.running);

  const playlistsAsked = state.providers.some((p) => p.name === "playlists");
  const videosComing = state.providers.some((p) => p.name !== "playlists" && (p.state === "running" || p.more));
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const shown = useMemo(() => {
    const kept = state.results.filter(
      (r) => (type === "videos" ? !r.playlist_id : type === "playlists" ? Boolean(r.playlist_id) : type === "episodes" ? !isShow(r) : type === "shows" ? isShow(r) : true) && passes(r, filters),
    );
    if (!sorted) return type === "all" && playlistsAsked ? mixPlaylists(kept, videosComing) : kept;
    const byKey = new Map(kept.map((r) => [r.key, r]));
    const first = sorted.map((key) => byKey.get(key)).filter((r): r is SearchResult => Boolean(r));
    const placed = new Set(sorted);
    return [...first, ...kept.filter((r) => !placed.has(r.key))];
  }, [state.results, sorted, type, playlistsAsked, videosComing, filters]);
  const showCount = state.results.filter(isShow).length;
  const order = (by: (a: SearchResult, b: SearchResult) => number) => setSorted([...state.results].sort(by).map((r) => r.key));
  const [sortedBy, setSortedBy] = useState<"best" | "new">("best");
  const playlistCount = state.results.filter((r) => r.playlist_id).length;

  const picks = state.results.filter((r) => r.pick).length;
  const checked = state.results.length - state.pending;
  const searching = state.running > 0;
  const failedProviders = state.providers.filter((p) => p.state === "failed");
  const nothing = state.results.length === 0 && !searching;
  return (
    <section aria-label={`Results for ${state.query}`} className="anim-fade flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        <p className="text-sm text-ink-2" aria-live="polite">
          {state.results.length} {state.results.length === 1 ? "result" : "results"} for{" "}
          <strong className="text-ink">“{state.query}”</strong>
          {picks > 0 && <span className="text-emerald-200"> · {picks} right for your level</span>}
          {state.pending > 0 ? (
            <span className="ml-2 inline-flex items-center gap-1.5 text-accent">
              <Spinner /> checking levels… {checked} of {state.results.length}
            </span>
          ) : (
            state.results.length > 0 && (
              <span className="text-ink-3">
                {state.results.some((r) => r.state === "unchecked") ? " · the first ones rated for your level" : " · each rated for your level"}
              </span>
            )
          )}
        </p>
        <div className="flex flex-wrap items-center gap-1.5">
          {playlistsAsked && (
            <div role="group" aria-label="Show" className="flex gap-1">
              <SortButton pressed={type === "all"} onClick={() => setType("all")} hint="Videos, with a few playlists among them">
                All
              </SortButton>
              <SortButton pressed={type === "videos"} onClick={() => setType("videos")} hint="Only single videos">
                Videos
              </SortButton>
              <SortButton pressed={type === "playlists"} onClick={() => setType("playlists")} hint="Only whole playlists: open one, or save all of it">
                {`Playlists${playlistCount ? ` · ${playlistCount}` : ""}`}
              </SortButton>
            </div>
          )}
          {state.kind === "podcast" && (
            <div role="group" aria-label="Show" className="flex gap-1">
              <SortButton pressed={type === "all"} onClick={() => setType("all")} hint="Episodes and shows">
                All
              </SortButton>
              <SortButton pressed={type === "episodes"} onClick={() => setType("episodes")} hint="Only single episodes">
                Episodes
              </SortButton>
              <SortButton pressed={type === "shows"} onClick={() => setType("shows")} hint="Only whole shows, to follow">
                {`Shows${showCount ? ` · ${showCount}` : ""}`}
              </SortButton>
            </div>
          )}
          {state.results.length > 1 && (
            <div role="group" aria-label="Order" className="flex gap-1">
              <SortButton pressed={!sorted} onClick={() => setSorted(null)} hint="In the order the results arrived">
                Search order
              </SortButton>
              <SortButton
                pressed={Boolean(sorted) && sortedBy === "best"}
                onClick={() => {
                  order(bestFirst);
                  setSortedBy("best");
                }}
                hint="Right for your level and your taste first; sorted now, later results join at the end"
              >
                Best for you
              </SortButton>
              {state.kind !== "video" && (
                <SortButton
                  pressed={Boolean(sorted) && sortedBy === "new"}
                  onClick={() => {
                    order(newestFirst);
                    setSortedBy("new");
                  }}
                  hint="Newest first, then those without a date; later results join at the end"
                >
                  Newest
                </SortButton>
              )}
            </div>
          )}
          <Button variant="ghost" className={cx("min-h-9 px-3", state.kind !== "video" && "phone:hidden")} onClick={onClear}>
            ← Back to suggestions
          </Button>
        </div>
      </div>
      {state.also_searched && (
        <p className="px-1 text-sm text-ink-2">
          In {languageName} that's <strong lang={lang} className="text-ink">{state.also_searched}</strong>, so that was searched for.
        </p>
      )}
      <ProviderBar providers={state.providers} />
      {state.kind !== "video" && state.results.length > 0 && <FilterBar filters={filters} onChange={setFilters} />}
      {nothing ? (
        failedProviders.length === state.providers.length ? (
          <p role="alert" className="rounded-2xl border border-red-400/25 bg-red-500/[0.07] p-5 text-sm text-red-100">
            The search couldn't reach {failedProviders.map((p) => p.label).join(" or ")}. Check your connection, then try again.
          </p>
        ) : (
          <p className="rounded-2xl border border-white/10 bg-white/[0.035] p-5 text-sm text-ink-2">
            Nothing found. Try other words, or words in {languageName}.
          </p>
        )
      ) : (
        <ul className={GRID}>
          {shown.map((result, n) => (
            <li key={result.key} className="anim-in" style={{ "--i": n % 18 } as React.CSSProperties}>
              {isShow(result) ? <ShowResult lang={lang} result={result} /> : result.playlist_id ? <PlaylistCard lang={lang} result={result} /> : <ResultCard lang={lang} result={result} kind={state.kind} />}
            </li>
          ))}
          {shown.length === 0 && state.results.length > 0 && filters !== NO_FILTERS && (
            <li className="col-span-full flex flex-wrap items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.035] p-5 text-sm text-ink-2">
              None of the {state.results.length} results fits these filters.
              <Button className="min-h-9 px-3" onClick={() => setFilters(NO_FILTERS)}>Clear the filters</Button>
            </li>
          )}
          {shown.length === 0 && !searching && type !== "all" && filters === NO_FILTERS && (
            <li className="col-span-full rounded-2xl border border-white/10 bg-white/[0.035] p-5 text-sm text-ink-2">
              No {{ all: "results", playlists: "playlists", videos: "single videos", episodes: "episodes", shows: "shows" }[type]} found for “{state.query}”.
            </li>
          )}
          {searching &&
            Array.from({ length: state.results.length === 0 ? 6 : 3 }, (_, n) => (
              <li key={`wait-${n}`} aria-hidden="true">
                <Skeleton className="aspect-[4/3.6] rounded-2xl" />
              </li>
            ))}
        </ul>
      )}
      <div ref={scroll.sentinel} aria-hidden="true" />
      {!nothing && (
        <ListFooter
          failed={scroll.failed}
          error={more.error?.message ?? failedProviders.map((p) => `${p.label}: ${p.error ?? "no answer"}`).join(" · ")}
          onRetry={() => {
            more.reset();
            void more.mutateAsync().catch(() => undefined);
          }}
          atEnd={state.exhausted}
          end={`That's everything found for “${state.query}” (${state.results.length}).`}
        />
      )}
    </section>
  );
}

function SortButton({ pressed, onClick, hint, children }: { pressed: boolean; onClick: () => void; hint: string; children: string }) {
  return (
    <button
      type="button"
      title={hint}
      aria-pressed={pressed}
      onClick={onClick}
      className={cx(
        "min-h-8 rounded-full border px-3 text-xs font-semibold transition",
        pressed ? "border-accent/60 bg-accent/18 text-accent" : "border-white/12 text-ink-2 hover:bg-white/8",
      )}
    >
      {children}
    </button>
  );
}

/** Where the search is asking, and how each place is doing: still answering, slow, done (how many, how fast), failed. */
function ProviderBar({ providers }: { providers: SearchProvider[] }) {
  return (
    <ul aria-label="Searched" className="flex flex-wrap gap-1.5 px-1">
      {providers.map((p) => (
        <li
          key={p.name}
          title={
            p.state === "failed"
              ? `${p.label} didn't answer: ${p.error ?? ""}. It's asked again when you scroll on or press Try again.`
              : undefined
          }
          className={cx(
            "inline-flex min-h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs",
            p.state === "failed" ? "border-red-400/30 bg-red-500/10 text-red-200" : "border-white/10 bg-white/[0.04] text-ink-2",
          )}
        >
          {p.state === "running" && <Spinner />}
          <span className="font-semibold text-ink">{p.label}</span>
          {p.state === "running" && <span>{p.slow ? "slow to answer…" : "searching…"}</span>}
          {p.state === "done" && (
            <span className="tabular-nums">
              {p.count}
              {p.ms !== null && <span className="text-ink-3"> · {(p.ms / 1000).toFixed(1)} s</span>}
            </span>
          )}
          {p.state === "failed" && <span>didn't answer{p.count > 0 ? ` (${p.count} shown)` : ""}</span>}
        </li>
      ))}
    </ul>
  );
}

const PROVIDER_SHORT: Record<string, string> = {
  library: "Your library",
  youtube: "YouTube",
  playlists: "YouTube",
  news: "News",
  wikipedia: "Wikipedia",
  texts: "In your texts",
  sites: "Followed site",
  wikis: "Wikimedia",
  episodes: "Apple Podcasts",
  shows: "Apple Podcasts",
};

/** A whole show in the results: follow it, and its episodes come to Podcasts. */
function ShowResult({ lang, result }: { lang: string; result: SearchResult }) {
  const follow = useFollowShow(lang);
  return (
    <div className="flex h-full flex-col gap-3 rounded-2xl border border-white/10 bg-white/[0.045] p-3">
      <div className="flex gap-3">
        <Thumb src={result.image} className="size-24 shrink-0 rounded-xl object-cover" fallback={<div className="size-24 shrink-0 rounded-xl bg-white/8" />} />
        <div className="min-w-0 flex-1">
          <p className="line-clamp-3 text-[15px] leading-snug font-semibold">{result.title}</p>
          <p className="mt-1 truncate text-xs text-ink-3">{result.channel}</p>
          <p className="mt-1 text-xs text-ink-2">
            {["Show", result.video_count ? `${result.video_count} episodes` : null, result.level?.named].filter(Boolean).join(" · ")}
          </p>
        </div>
      </div>
      {follow.isError && <p role="alert" className="text-xs text-red-200">{follow.error.message}</p>}
      <Button className="mt-auto" disabled={follow.isPending || follow.isSuccess} onClick={() => follow.mutate(result.feed_url as string)}>
        {follow.isSuccess ? "Following" : follow.isPending ? "Following…" : "Follow"}
      </Button>
    </div>
  );
}

/** A whole playlist in the results: opens its page (its videos in order); the bookmark saves all of it to Watch later,
 * the heart to Favourites. */
function PlaylistCard({ lang, result }: { lang: string; result: SearchResult }) {
  const playlistId = result.playlist_id as string;
  return (
    <div className="group relative h-full">
      <Link
        to="/watch/playlist/$playlistId"
        params={{ playlistId }}
        className="relative flex h-full w-full flex-col overflow-hidden rounded-2xl border border-white/10 bg-white/[0.045] text-left transition group-hover:-translate-y-0.5 hover:border-white/20 hover:bg-white/[0.08]"
      >
        <PlaylistPicture videoId={result.thumbnail_video} count={result.video_count} className="px-2 pt-3" />
        <PlaylistCardText result={result} />
      </Link>
      <div className="absolute top-5 left-4 flex gap-1.5 transition group-hover:-translate-y-0.5">
        {(["later", "favourites"] as const).map((list) => (
          <SavePlaylistButton
            key={list}
            lang={lang}
            playlistId={playlistId}
            title={result.title}
            saved={(result.lists ?? []).includes(list)}
            list={list}
            variant="icon"
          />
        ))}
      </div>
    </div>
  );
}

function PlaylistCardText({ result }: { result: SearchResult }) {
  return (
    <div className="flex flex-1 flex-col gap-1 p-3">
      <span className="line-clamp-2 text-[15px] leading-snug font-semibold">{displayTitle(result.title)}</span>
      <span className="truncate text-xs text-ink-3">{result.channel ?? ""}</span>
      <span className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-1 text-xs text-ink-2">
        <span className="font-semibold text-ink-2">{isChannelList(result.playlist_id ?? "") ? "Channel" : "Playlist"}</span>
        {(result.lists ?? []).includes("later") && <span className="text-accent">in Watch later</span>}
        {(result.lists ?? []).includes("favourites") && <span className="text-rose-300">in Favourites</span>}
        <span className="text-ink-3">YouTube</span>
      </span>
    </div>
  );
}

const ITEM_PAGE = { video: "/watch/$itemId", article: "/read/$itemId", podcast: "/listen/$itemId" } as const;

function ResultCard({ lang, result, kind }: { lang: string; result: SearchResult; kind: SearchKind }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const item = result.item;
  const open = useMutation({
    // a result not saved yet (an article whose level is still being checked) is added when you open it
    mutationFn: () =>
      kind === "podcast"
        ? api.podcastEpisode(lang, result.feed_url ?? "", result.guid ?? "")
        : kind === "video"
        ? api.addYouTube(lang, result.url ?? `https://www.youtube.com/watch?v=${result.video_id}`)
        : api.addArticle(lang, result.url ?? ""),
    onSuccess: (added) => {
      void qc.invalidateQueries({ queryKey: ["search"] });
      void navigate({ to: ITEM_PAGE[kind], params: { itemId: String(added.id) } });
    },
  });
  const externalId = item?.external_id ?? result.video_id;
  const picture = kind === "video" && externalId ? videoThumb({ source: "youtube", external_id: externalId }) : (item?.image ?? result.image);
  const seconds = item?.duration_sec ?? result.duration_sec;
  const minutes = kind !== "article" ? (seconds ? Math.round(seconds / 60) : null) : readingMinutes(item?.word_count ?? null);
  const length = minutes ? (kind !== "article" ? `${minutes} min` : `${minutes} min read`) : null;
  const title = displayTitle(item?.title ?? result.title);
  const sub = item?.creator ?? result.channel ?? item?.site ?? result.site ?? "";
  const note = STATE_NOTE[result.state];
  const off = result.state === "other_language" || result.state === "no_captions" || result.state === "failed";
  const from = [result.provider, ...result.also].map((p) => PROVIDER_SHORT[p] ?? p);
  const body = (
    <>
      <div className="relative aspect-video overflow-hidden bg-black/40">
        <Thumb
          src={picture}
          referrerPolicy="no-referrer"
          className={cx("h-full w-full object-cover transition duration-500 group-hover:scale-[1.03]", off && "opacity-60")}
          fallback={<div className="flex h-full items-center justify-center px-3 text-center text-xs text-ink-3">{sub}</div>}
        />
        <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-14 bg-gradient-to-b from-black/45 to-transparent" />
        <div className="absolute top-2 left-2 flex flex-wrap gap-1">
          {result.state === "measuring" ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-black/55 px-2 py-0.5 text-[11px] font-semibold text-ink-2 backdrop-blur-md">
              <Spinner className="size-3" /> checking level…
            </span>
          ) : (
            <LevelChip band={item?.band ?? result.level?.band ?? null} coverage={item?.coverage ?? result.level?.coverage ?? null} estimated={item ? Boolean(item.estimated) : result.level?.basis === "label"} className="bg-black/55" />
          )}
        </div>
        {result.pick && (
          <span
            title={result.reasons.join(" · ") || "Right for your level"}
            className="absolute top-2 right-2 rounded-full bg-accent px-2 py-0.5 text-[11px] font-bold text-accent-ink shadow"
          >
            ★ Good pick
          </span>
        )}
        {item?.watched && !result.pick && (
          <span className="absolute top-2 right-2 rounded-full bg-emerald-400/85 px-2 py-0.5 text-[11px] font-bold text-emerald-950">
            {{ video: "watched", article: "read", podcast: "heard" }[kind]}
          </span>
        )}
        {length && <span className="absolute right-2 bottom-2 rounded-md bg-black/75 px-1.5 py-0.5 text-[11px] font-semibold">{length}</span>}
      </div>
      <div className="flex flex-1 flex-col gap-1 p-3">
        <span className={cx("line-clamp-2 text-[15px] leading-snug font-semibold", off && "text-ink-2")}>{title}</span>
        <span className="truncate text-xs text-ink-3">{sub}</span>
        {kind !== "video" && result.snippet && (!item || result.provider === "texts") && <span className="line-clamp-2 text-xs text-ink-3">{result.snippet}</span>}
        <span className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-1 text-xs text-ink-2">
          {note ? (
            <span className={off ? "text-warn" : "text-ink-3"}>{note}</span>
          ) : (
            item?.expected_unknown != null && <span>≈ {Math.round(item.expected_unknown)} new words</span>
          )}
          {result.level?.named && <span>{result.level.named}</span>}
          {result.published && <span className="text-ink-3">{formatDay(localDayOf(result.published))}</span>}
          <span className="text-ink-3">{from.join(" · ")}</span>
        </span>
        {open.isError && (
          <span role="alert" className="text-xs text-red-200">
            {open.error.message}
          </span>
        )}
      </div>
    </>
  );
  const shell = cx(
    "group relative flex h-full w-full flex-col overflow-hidden rounded-2xl border bg-white/[0.045] text-left transition hover:-translate-y-0.5 hover:border-white/20 hover:bg-white/[0.08]",
    result.pick ? "border-accent/45" : "border-white/10",
  );
  if (item) {
    return (
      <Link to={ITEM_PAGE[kind]} params={{ itemId: String(item.id) }} className={shell}>
        {body}
      </Link>
    );
  }
  if (result.state === "failed" && result.url) {
    // paywall or bot check: it can only be read on its own site
    return (
      <a href={result.url} target="_blank" rel="noreferrer noopener" className={shell}>
        {body}
      </a>
    );
  }
  return (
    <button
      type="button"
      className={shell}
      disabled={open.isPending || !(result.url || result.video_id || result.guid)}
      onClick={() => open.mutate()}
      aria-busy={open.isPending}
    >
      {body}
    </button>
  );
}
