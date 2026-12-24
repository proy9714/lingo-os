import { type InfiniteData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { ApiError, api, usesLocalCopy } from "./client";
import { forget, resetOrders, unforget, withoutGone } from "../lib/stableOrder";
import type { ContinueList, DismissReason, Interest, Interests, Surprise, Wish } from "./types";
import type { ContentItem, FeedPage, FeedShelf, GrammarReference, LevelFilter, Language, LibraryState, Opinion, PlaylistListName, RelatedList, Settings, Shelf, UpNext } from "./types";
import { useSyncState } from "../sync/remote";

/** Polling stops while the computer is out of reach (it starts again once it answers). */
const offline = () => useSyncState.getState().online === false;

export const keys = {
  settings: ["settings"] as const,
  languages: ["languages"] as const,
  today: (lang: string) => ["today", lang] as const,
  overview: ["overview"] as const,
  recent: (lang: string) => ["recent", lang] as const,
  system: ["system"] as const,
  flags: ["tracker-flags"] as const,
};

/** Everything that changes when time is logged or imported. */
const ACTIVITY_KEYS = [["today"], ["overview"], ["recent"], ["tracker-flags"]];

export const useSettings = () => useQuery({ queryKey: keys.settings, queryFn: api.settings });
export const useLanguages = () => useQuery({ queryKey: keys.languages, queryFn: api.languages, staleTime: Infinity });

/** Every language Lingo OS can teach; polls while one is being downloaded, and refreshes yours when it's ready. */
export function useLanguageCatalog() {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["language-catalog"],
    queryFn: api.languageCatalog,
    refetchInterval: (q) => (q.state.data?.some((l) => l.installing) ? 1500 : false),
  });
  const installing = query.data?.filter((l) => l.installing).map((l) => l.code).join(",") ?? "";
  const was = useRef(installing);
  useEffect(() => {
    if (was.current && was.current !== installing) {
      for (const key of [keys.languages, keys.settings, ["today"], ["overview"], ["tts-voices"]]) void qc.invalidateQueries({ queryKey: key });
    }
    was.current = installing;
  }, [installing, qc]);
  return query;
}

function useLanguageMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of [keys.languages, keys.settings, ["language-catalog"], ["today"], ["overview"], ["tts-voices"]]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

/** Where you start in a language: your chosen level, hours before Lingo OS, imported history. */
export const useStartingPoint = (code: string) =>
  useQuery({ queryKey: ["starting-point", code], queryFn: () => api.languageStart(code), enabled: Boolean(code), retry: false });

export const useImportHistoryList = (code: string) =>
  useQuery({
    queryKey: ["import-history", code],
    queryFn: () => api.importHistoryList(code),
    enabled: Boolean(code),
    refetchInterval: (q) => (busy(q.state.data?.job?.status) ? 2500 : false),
  });

function useStartMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      resetOrders(); // a new starting level re-ranks everything: show the new best first
      for (const key of [["starting-point"], ["import-history"], ["level"], ["today"], ["overview"], ["recent"], ["feed"], ["recommend"], ["discover-pool"], ["evidence"], ["tracker-flags"]]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

export const useSetExam = () =>
  useStartMutation((v: { code: string; exam: { exam: string; level: string; passed_on?: string } | null }) => api.setLanguageExam(v.code, v.exam));
export const useSetLevel = () => useStartMutation((v: { code: string; level: string }) => api.setLanguageLevel(v.code, v.level));
export const useSetBaseline = () => useStartMutation((v: { code: string; hours: number }) => api.setLanguageBaseline(v.code, v.hours));
export const useImportHistory = () => useStartMutation((v: { code: string; file: File }) => api.importHistory(v.code, v.file));

export const useAddLanguage = () => useLanguageMutation((v: { code: string; variant?: string }) => api.addLanguage(v.code, v.variant));
export const useRemoveLanguage = () => useLanguageMutation((code: string) => api.removeLanguage(code));
export const useSetLanguageVariant = () =>
  useLanguageMutation((v: { code: string; variant: string }) => api.setLanguageVariant(v.code, v.variant));
export const useOverview = () => useQuery({ queryKey: keys.overview, queryFn: api.overview });
export const useSystemStatus = () => useQuery({ queryKey: keys.system, queryFn: api.systemStatus });
export const useTrackerFlags = () => useQuery({ queryKey: keys.flags, queryFn: api.trackerFlags });

export const useToday = (lang: string | undefined) =>
  useQuery({
    queryKey: keys.today(lang ?? ""),
    queryFn: () => api.today(lang as string),
    enabled: Boolean(lang),
    refetchInterval: () => (offline() ? false : 60_000),
  });

export const useRecent = (lang: string | undefined) =>
  useQuery({ queryKey: keys.recent(lang ?? ""), queryFn: () => api.recent(lang as string), enabled: Boolean(lang) });

export interface ActiveLanguage {
  code: string;
  language: Language | undefined;
  languages: Language[];
  settings: Settings | undefined;
}

export function useActiveLanguage(): ActiveLanguage {
  const settings = useSettings().data;
  const languages = useLanguages().data ?? [];
  const code = settings?.active_language ?? languages[0]?.code ?? "";
  return { code, language: languages.find((l) => l.code === code), languages, settings };
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.patchSettings,
    onMutate: async (patch) => {
      await qc.cancelQueries({ queryKey: keys.settings });
      const previous = qc.getQueryData<Settings>(keys.settings);
      if (previous) qc.setQueryData<Settings>(keys.settings, { ...previous, ...patch, goals: { ...previous.goals, ...patch.goals } });
      return { previous };
    },
    onError: (_err, _patch, context) => {
      if (context?.previous) qc.setQueryData(keys.settings, context.previous);
    },
    onSuccess: (data) => {
      qc.setQueryData(keys.settings, data);
      void qc.invalidateQueries({ queryKey: ["today"] });
    },
  });
}

function useActivityMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of ACTIVITY_KEYS) void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: keys.settings });
    },
  });
}

// ---------------------------------------------------------------- Phase 1

/** Everything that shows word statuses. */
const WORD_KEYS = [["annotate"], ["words"], ["word"], ["vocab-summary"], ["level"], ["reader"], ["transcript"], ["manga-page"], ["manga-facing"], ["manga-vocab"]];

export const useAnnotation = (lang: string, text: string) =>
  useQuery({
    queryKey: ["annotate", lang, text],
    queryFn: () => api.annotate(lang, text),
    enabled: Boolean(lang && text.trim()),
    staleTime: Infinity,
  });

export const useWords = (lang: string, status: string, q: string, limit: number) =>
  useQuery({ queryKey: ["words", lang, status, q, limit], queryFn: () => api.words({ lang, status, q, limit }) });

export const useWord = (id: number | null) =>
  useQuery({ queryKey: ["word", id], queryFn: () => api.word(id as number), enabled: id !== null });

export const useVocabSummary = (lang: string) =>
  useQuery({ queryKey: ["vocab-summary", lang], queryFn: () => api.vocabSummary(lang) });

export const useLevelOverview = (lang: string) =>
  useQuery({ queryKey: ["level", lang], queryFn: () => api.levelOverview(lang) });

function useWordMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of WORD_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export const useSetStatus = () => useWordMutation(api.setStatus);

/** Words that moved up by themselves recently (learning → familiar → known). */
/** Where a word stands and why (no review dates: words come back through what you watch and read). */
export const useWordProgress = (id: number | null | undefined, status?: string) =>
  useQuery({
    queryKey: ["words", "progress", id, status],
    queryFn: () => api.wordProgress(id as number),
    enabled: Boolean(id) && status !== undefined && status !== "seen" && status !== "ignored",
    retry: false,
    staleTime: 60_000,
  });

// ---------------------------------------------------------------- podcasts

export const usePodcastShows = (lang: string) =>
  useQuery({ queryKey: ["podcasts", lang], queryFn: () => api.podcastShows(lang), enabled: Boolean(lang) });

export const usePodcastSearch = (lang: string, q: string, enabled: boolean) =>
  useQuery({
    queryKey: ["podcast-search", lang, q],
    queryFn: () => api.podcastSearch(lang, q),
    enabled: Boolean(lang) && enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });

/** A show and its episodes, newest first, a page at a time (infinite scroll). */
export const usePodcastEpisodes = (id: number | null) =>
  useInfiniteQuery({
    queryKey: ["podcast-episodes", id],
    queryFn: ({ pageParam }) => api.podcastEpisodes(id as number, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    enabled: id !== null,
  });

/** Following or unfollowing a show changes the shows, their episodes and the Listen suggestions. */
export function usePodcastMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of [["podcasts"], ["podcast-search"], ["podcast-episodes"], ["feed"], ["recommend"], ["content"]]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

/** Check the shows you follow for new episodes when the Podcasts page opens (the API does it at most twice a day). */
export function usePodcastRefresh(lang: string) {
  const qc = useQueryClient();
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (!lang || asked.current === lang) return;
    asked.current = lang;
    void api
      .podcastRefresh(lang)
      .then((r) => {
        if (r.added || r.measured) for (const key of [["podcasts"], ["podcast-episodes"], ["feed"]]) void qc.invalidateQueries({ queryKey: key });
      })
      .catch(() => undefined);
  }, [lang, qc]);
}

export const useWordModel = (lang: string) =>
  useQuery({ queryKey: ["words", "model", lang], queryFn: () => api.wordModel(lang), enabled: Boolean(lang) });

export function useSetWordModel() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: api.setWordModel,
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["words"] }),
  });
}

export const useWordMoves = (lang: string) =>
  useQuery({ queryKey: ["words", "moves", lang], queryFn: () => api.wordMoves(lang), enabled: Boolean(lang) });
export const usePatchWord = () =>
  useWordMutation((v: { id: number; patch: Parameters<typeof api.patchWord>[1] }) => api.patchWord(v.id, v.patch));
export const useLevelMutation = <TVars, TData>(fn: (vars: TVars) => Promise<TData>) => useWordMutation(fn);

// ---------------------------------------------------------------- Phase 2

export const useContentList = (lang: string, q: string, shelf: Shelf = "watch") =>
  useQuery({
    queryKey: ["content", lang, q, shelf],
    queryFn: () => api.content(lang, q, shelf),
    // books are analysed in the background: poll until they're done
    refetchInterval: (query) =>
      query.state.data?.items.some((i) => i.analysis_status === "queued" || i.analysis_status === "running") ? 3000 : false,
  });

export const useContentItem = (id: number) => useQuery({ queryKey: ["content-item", id], queryFn: () => api.contentItem(id) });

export const useTranscript = (id: number) =>
  useQuery({ queryKey: ["transcript", id], queryFn: () => api.transcript(id), staleTime: 60_000 });

export const useEvidence = (lang: string) =>
  useQuery({
    queryKey: ["evidence", lang],
    queryFn: () => api.evidence(lang),
    refetchInterval: (query) => {
      const status = query.state.data?.job?.status;
      return status === "queued" || status === "running" ? 2000 : false;
    },
  });

export function useContentMutation<TVars, TData>(fn: (vars: TVars) => Promise<TData>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: () => {
      for (const key of [["content"], ["content-item"], ["transcript"], ["evidence"], ["import-history"], ["level"], ["annotate"], ["recommend"], ["feed"], ["discover-pool"]]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

const SUGGESTION_KEYS = [["feed"], ["recommend"], ["continue"], ["interests"], ["related"], ["content"], ["content-item"], ["discover-pool"], ["taste"], ["evidence"]];

/** Take an item off every suggestion list in the cache at once, before the API answers. */
async function removeFromSuggestions(qc: ReturnType<typeof useQueryClient>, id: number) {
  forget(id);
  await Promise.all([qc.cancelQueries({ queryKey: ["feed"] }), qc.cancelQueries({ queryKey: ["recommend"] })]);
  qc.setQueriesData<InfiniteData<FeedPage>>({ queryKey: ["feed"] }, (data) =>
    data ? { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.filter((i) => i.id !== id), total: Math.max(0, p.total - (p.items.some((i) => i.id === id) ? 1 : 0)) })) } : data,
  );
  qc.setQueriesData<UpNext>({ queryKey: ["recommend"] }, (data) => (data ? { ...data, picks: data.picks.filter((i) => i.id !== id) } : data));
  qc.setQueriesData<ContinueList>({ queryKey: ["continue"] }, (data) => (data ? { ...data, items: data.items.filter((i) => i.id !== id) } : data));
  qc.setQueriesData<RelatedList>({ queryKey: ["related"] }, (data) => (data ? { ...data, items: data.items.filter((i) => i.id !== id) } : data));
}

/** Not interested: hidden from suggestions for good. Again with a reason: what to do with others like it. */
export function useDismiss() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, reason }: { id: number; reason?: DismissReason }) => api.dismiss(id, true, reason),
    onMutate: ({ id }) => removeFromSuggestions(qc, id),
    onError: (_error, { id, reason }) => {
      if (!reason) unforget(id); // it wasn't hidden: the reload below brings it back
    },
    onSuccess: (_ok, { reason }) => {
      if (reason) resetOrders(); // others like it leave or sink too
    },
    onSettled: () => {
      for (const key of SUGGESTION_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** Undo "not interested": it can be suggested again. */
export function useUndoDismiss() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => api.dismiss(id, false),
    onSuccess: (_ok, id) => {
      unforget(id);
      resetOrders();
      for (const key of SUGGESTION_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/**
 * Like or dislike something while watching, reading or listening (null takes it back). The thumbs show it at once;
 * a dislike also takes it off every suggestion list, and the suggestions reload to lean toward or away from it.
 */
export function useOpinion() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: number; opinion: Opinion | null }) => api.setOpinion(v.id, v.opinion),
    onMutate: async ({ id, opinion }) => {
      await qc.cancelQueries({ queryKey: ["content-item", id] });
      const before = qc.getQueryData<ContentItem>(["content-item", id]);
      qc.setQueryData<ContentItem>(["content-item", id], (item) =>
        item ? { ...item, metadata: { ...item.metadata, opinion: opinion ?? undefined } } : item,
      );
      if (opinion === "dislike") await removeFromSuggestions(qc, id);
      return { before };
    },
    onError: (_error, { id }, context) => {
      if (context?.before) qc.setQueryData(["content-item", id], context.before);
    },
    onSettled: () => {
      for (const key of SUGGESTION_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** Watch later / read later / listen later: the card shows it at once, the Later tabs catch up from the API. */
export function useLater() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: number; later: boolean }) => api.saveForLater(v.id, v.later),
    onMutate: async ({ id, later }) => {
      await Promise.all([qc.cancelQueries({ queryKey: ["feed"] }), qc.cancelQueries({ queryKey: ["recommend"] })]);
      const mark = <T extends { id: number }>(i: T) => (i.id === id ? { ...i, later } : i);
      qc.setQueriesData<InfiniteData<FeedPage>>({ queryKey: ["feed"] }, (data) =>
        data ? { ...data, pages: data.pages.map((p) => ({ ...p, items: p.items.map(mark) })) } : data,
      );
      qc.setQueriesData<UpNext>({ queryKey: ["recommend"] }, (data) => (data ? { ...data, picks: data.picks.map(mark) } : data));
    },
    onSettled: () => {
      for (const key of [["content"], ["content-item"], ["podcast-episodes"]]) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

const PLAYLIST_PAGE = 50; // the API's page size for a playlist (services/playlists.py PAGE)

/** A YouTube playlist's videos in order, a page at a time; polls while the next videos' levels are being checked. */
export const usePlaylist = (lang: string, id: string) =>
  useInfiniteQuery({
    queryKey: ["playlist", lang, id],
    queryFn: ({ pageParam }) => api.playlist(lang, id, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.more ? last.offset + PLAYLIST_PAGE : undefined),
    refetchInterval: (query) => (query.state.data?.pages[0]?.measuring ? 4000 : false),
    staleTime: 30_000,
  });

/** The playlists saved to one list (Watch later or Favourites), with how far you've got through each. */
export const useSavedPlaylists = (lang: string, list: PlaylistListName) =>
  useQuery({
    queryKey: ["playlists", lang, list],
    queryFn: () => api.savedPlaylists(lang, list),
  });

/** Save a whole playlist to Watch later or Favourites, or take it off that list. */
export function useSavePlaylist(lang: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; saved: boolean; list: PlaylistListName }) => api.savePlaylist(lang, v.id, v.saved, v.list),
    onSettled: () => {
      for (const key of [["playlist"], ["playlists"], ["search"], ["content"], ["feed"]]) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

/** Mark something as already watched (or undo it). It leaves the suggestions at once and joins the Watched tab. */
export function useMarkWatched() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: number; watched: boolean }) => api.markWatched(v.id, v.watched),
    onMutate: async ({ id, watched }) => {
      if (watched) await removeFromSuggestions(qc, id);
      else unforget(id);
    },
    onError: (_error, { id, watched }) => {
      if (watched) unforget(id);
    },
    onSettled: () => {
      for (const key of SUGGESTION_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export const useLogManual = () => useActivityMutation(api.logManual);
export const useImportTracker = () => useActivityMutation((path?: string) => api.importTracker(path));
export const useCountFlag = () => useActivityMutation(api.countFlag);

// ---------------------------------------------------------------- Phase 3

// what you just hid never shows again, whatever an answer already on its way still says
const leftToSuggest = (data: UpNext): UpNext => ({ ...data, picks: withoutGone(data.picks) });

export const useRecommend = (lang: string) =>
  useQuery({ queryKey: ["recommend", lang], queryFn: () => api.recommend(lang, 12), staleTime: 60_000, select: leftToSuggest });

// (asked for again each time it's turned to, even just after: that's how your place is kept)
export const useReaderPage = (id: number, page: number, enabled = true) =>
  useQuery({ queryKey: ["reader", id, page], queryFn: () => api.readerPage(id, page), placeholderData: (previous) => previous, staleTime: 0, enabled });

export const usePageList = (id: number) => useQuery({ queryKey: ["pages", id], queryFn: () => api.pageList(id), staleTime: Infinity });

// ---------------------------------------------------------------- Phase 4

export const useAiStatus = () => useQuery({ queryKey: ["ai-status"], queryFn: api.aiStatus, staleTime: 5 * 60_000 });
export const useAiUsage = () => useQuery({ queryKey: ["ai-usage"], queryFn: api.aiUsage });
export const useAiProviders = () => useQuery({ queryKey: ["ai-providers"], queryFn: api.aiProviders, staleTime: 60_000 });
export const useAiModels = (provider: string, enabled: boolean) =>
  useQuery({ queryKey: ["ai-models", provider], queryFn: () => api.aiModels(provider), enabled, staleTime: 30 * 60_000, retry: false });

// ---------------------------------------------------------------- Phase 5

export const useMangaInbox = () => useQuery({ queryKey: ["manga-inbox"], queryFn: api.mangaInbox, staleTime: Infinity });

export const useMangaPage = (id: number, page: number, enabled = true) =>
  useQuery({ queryKey: ["manga-page", id, page], queryFn: () => api.mangaPage(id, page), placeholderData: (previous) => previous, staleTime: 0, enabled });

/** The other page of a spread: shown beside the one you're on, which is the one that's kept as your place. */
export const useFacingPage = (id: number, page: number, enabled: boolean) =>
  useQuery({ queryKey: ["manga-facing", id, page], queryFn: () => api.mangaPage(id, page, true), placeholderData: (previous) => previous, enabled });

export const useMangaVocab = (id: number, enabled: boolean) =>
  useQuery({ queryKey: ["manga-vocab", id], queryFn: () => api.mangaVocab(id), enabled, staleTime: 60_000 });

// ---------------------------------------------------------------- Phases 6–7

export const useTutorOptions = (lang: string) => useQuery({ queryKey: ["tutor-options", lang], queryFn: () => api.tutorOptions(lang) });
export const useTutorSessions = (lang: string) => useQuery({ queryKey: ["tutor-sessions", lang], queryFn: () => api.tutorSessions(lang) });
export const useTutorGrammar = (lang: string) => useQuery({ queryKey: ["tutor-grammar", lang], queryFn: () => api.tutorGrammar(lang) });
export const useShadowClips = (lang: string) => useQuery({ queryKey: ["shadow-clips", lang], queryFn: () => api.shadowClips(lang) });
/** Videos and episodes with a transcript, to pick one to shadow. */
export const useShadowSources = (lang: string, q: string) =>
  useQuery({ queryKey: ["shadow-sources", lang, q], queryFn: () => api.shadowSources(lang, q), placeholderData: (previous) => previous });
/** Your best score on each line of one video or episode you're shadowing. */
export const useShadowItemProgress = (itemId: number | null) =>
  useQuery({ queryKey: ["shadow-item", itemId], queryFn: () => api.shadowItemProgress(itemId as number), enabled: itemId !== null });
export const useShadowClip = (id: number | null) =>
  useQuery({ queryKey: ["shadow-clip", id], queryFn: () => api.shadowClip(id as number), enabled: id !== null });

// ---------------------------------------------------------------- Phase 8

const busy = (status?: string) => status === "queued" || status === "running";

export const useDiscoverStatus = () =>
  useQuery({
    queryKey: ["discover-status"],
    queryFn: api.discoverStatus,
    refetchInterval: (query) => (busy(query.state.data?.job?.status) ? 2500 : false),
  });

export const useEvolveStatus = () =>
  useQuery({
    queryKey: ["evolve-status"],
    queryFn: api.evolveStatus,
    refetchInterval: (query) => (busy(query.state.data?.job?.status) ? 2500 : false),
  });

export const useReports = () => useQuery({ queryKey: ["reports"], queryFn: api.reports });
export const useReportText = (path: string | null) =>
  useQuery({ queryKey: ["report", path], queryFn: () => api.reportText(path as string), enabled: Boolean(path), staleTime: Infinity });
export const useSources = (lang: string) => useQuery({ queryKey: ["sources", lang], queryFn: () => api.sources(lang) });

// ---------------------------------------------------------------- suggestions, infinite scroll, background search

const FEED_PAGE = 24;
const LIBRARY_PAGE = 36;

/** A shelf's suggestions, best first, loaded a page at a time as you scroll. */
export const useFeed = (lang: string, shelf: FeedShelf, level?: LevelFilter) =>
  useInfiniteQuery({
    queryKey: ["feed", lang, shelf, level ?? "all"],
    queryFn: ({ pageParam }) => api.feed(lang, shelf, pageParam, FEED_PAGE, level),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 60_000,
  });

/** The library (watched videos, your shelf), a page at a time. */
export const useLibrary = (lang: string, shelf: FeedShelf, state: LibraryState, q: string) =>
  useInfiniteQuery({
    queryKey: ["content", lang, q, shelf, state, "paged"],
    queryFn: ({ pageParam }) => api.content(lang, q, shelf, { state, offset: pageParam, limit: LIBRARY_PAGE }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, page) => n + page.items.length, 0);
      return loaded < last.total && last.items.length > 0 ? loaded : undefined;
    },
    // books are analysed in the background: poll until they're done
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.items.some((i) => i.analysis_status === "queued" || i.analysis_status === "running"))
        ? 3000
        : false,
  });

/** Suggestion counts and the background search. Polls while a search runs. */
export const usePool = (lang: string) =>
  useQuery({
    queryKey: ["discover-pool", lang],
    queryFn: () => api.discoverPool(lang),
    enabled: Boolean(lang),
    // (a phone searches by itself: followed too)
    refetchInterval: (query) => (query.state.data?.searching && (!offline() || usesLocalCopy()) ? 3000 : offline() ? false : 60_000),
  });

export function useTopUp(lang: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (opts: { force?: boolean; shelf?: FeedShelf; atEnd?: boolean }) => api.topUp(lang, opts),
    onSuccess: (data) => {
      qc.setQueryData(["discover-pool", lang], data);
      void qc.invalidateQueries({ queryKey: ["discover-status"] });
    },
  });
}

/**
 * Ask for a background top-up once per language when the app opens (the API decides if one is needed). Retried
 * until the API answers: on a cold start the page often loads before the API is up.
 */
export function useAutoTopUp(lang: string) {
  const qc = useQueryClient();
  const asked = useRef<string | null>(null);
  const topUp = useMutation({
    mutationFn: (code: string) => api.topUp(code, {}),
    // a cold start often loads the page before the API is up; never retried while the computer is out of reach
    retry: (failures, error) => failures < 5 && !(error instanceof ApiError && error.status === 0),
    retryDelay: (attempt) => Math.min(1500 * 2 ** attempt, 15_000),
    onSuccess: (data, code) => {
      qc.setQueryData(["discover-pool", code], data);
      void qc.invalidateQueries({ queryKey: ["discover-status"] });
    },
    onError: (_error, code) => {
      if (asked.current === code) asked.current = null; // try again on the next render
    },
  });
  const { mutate } = topUp;
  useEffect(() => {
    if (lang && asked.current !== lang) {
      asked.current = lang;
      mutate(lang);
    }
  }, [lang, mutate]);
}

const localDay = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/**
 * Once a day per language, the first time the app is opened (or brought back) that day: the laptop re-scores your
 * content to your current level and taste and looks for new things, in the background. Nothing waits for it.
 */
export function useDailyRefresh(lang: string) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!lang) return;
    const check = () => {
      if (document.visibilityState !== "visible") return;
      const key = `lingo.daily.${lang}`;
      const today = localDay();
      if (localStorage.getItem(key) === today) return;
      localStorage.setItem(key, today);
      api
        .dailyRefresh(lang)
        .then((result) => {
          if (result.ran) void qc.invalidateQueries({ queryKey: ["discover-pool", lang] });
        })
        .catch(() => localStorage.removeItem(key)); // offline or starting up: try again next time
    };
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [lang, qc]);
}

/**
 * The background search, mounted once in the app shell: asks for a top-up as soon as the app opens (the API decides
 * if one is needed), pulls new finds into the suggestion lists while the search is still running, and refreshes
 * everything when it finishes.
 */
export function useSearchWatcher(lang: string) {
  const qc = useQueryClient();
  const pool = usePool(lang);
  useAutoTopUp(lang);
  useDailyRefresh(lang);
  const searching = pool.data?.searching;
  const sizes = pool.data ? `${pool.data.pools.watch}/${pool.data.pools.read}/${pool.data.estimated}` : "";
  const was = useRef(searching);
  const seen = useRef(sizes);
  const lastPull = useRef(0);

  useEffect(() => {
    if (was.current && searching === false) {
      for (const key of [["feed"], ["recommend"], ["content"], ["discover-status"]]) void qc.invalidateQueries({ queryKey: key });
    }
    was.current = searching;
  }, [searching, qc]);

  // While it runs: each time the pool grows, show the new finds. Lists keep the order you've seen and only append
  // (lib/stableOrder.ts), so finds can arrive one by one without the cards you're looking at moving.
  useEffect(() => {
    if (!searching || !sizes) {
      seen.current = sizes;
      return;
    }
    if (sizes === seen.current || Date.now() - lastPull.current < 2500) return;
    seen.current = sizes;
    lastPull.current = Date.now();
    void qc.invalidateQueries({ queryKey: ["feed", lang] });
    // keep Today's big pick steady while you look at it; only fill it in when it's still empty
    const upNext = qc.getQueryData<UpNext>(["recommend", lang]);
    if (!upNext || upNext.picks.length < 5) void qc.invalidateQueries({ queryKey: ["recommend", lang] });
  }, [searching, sizes, pool.dataUpdatedAt, lang, qc]);
  return pool;
}

/** The voices for a language and the chosen one; also tells the speech module which engine to use. */
export const useVoices = (lang: string) =>
  useQuery({ queryKey: ["tts-voices", lang], queryFn: () => api.ttsVoices(lang), enabled: Boolean(lang), staleTime: 5 * 60_000 });

export const useTutorTopics = (lang: string) =>
  useQuery({ queryKey: ["tutor-topics", lang], queryFn: () => api.tutorTopics(lang), staleTime: 30_000 });

/** Rate how hard something was; the API moves your level and re-ranks suggestions. */
export function useRateDifficulty() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: number; value: number | null }) => api.rateDifficulty(v.id, v.value),
    onSuccess: () => {
      for (const key of [["content-item"], ["content"], ["feed"], ["recommend"], ["taste"], ["discover-pool"]]) {
        void qc.invalidateQueries({ queryKey: key });
      }
    },
  });
}

/** What you said you want more of, less of or never. A change re-ranks every list. */
export const useInterests = (lang: string) => useQuery({ queryKey: ["interests", lang], queryFn: () => api.interests(lang), staleTime: 60_000 });

function useRerank<TVars, TData>(fn: (vars: TVars) => Promise<TData>, show: (data: Interests, vars: TVars) => Interests, lang: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onMutate: async (vars) => {
      await qc.cancelQueries({ queryKey: ["interests", lang] });
      const before = qc.getQueryData<Interests>(["interests", lang]);
      if (before) qc.setQueryData<Interests>(["interests", lang], show(before, vars));
      return { before };
    },
    onError: (_error, _vars, context) => {
      if (context?.before) qc.setQueryData(["interests", lang], context.before);
    },
    onSettled: () => {
      resetOrders();
      for (const key of SUGGESTION_KEYS) void qc.invalidateQueries({ queryKey: key });
    },
  });
}

export const useSetInterest = (lang: string) =>
  useRerank(
    (v: { kind: Interest["kind"]; name: string; wish: Wish | null }) => api.setInterest({ lang, ...v }),
    (data, { kind, name, wish }) => ({
      ...data,
      interests: [...data.interests.filter((i) => !(i.kind === kind && i.name === name)), ...(wish ? [{ kind, name, wish }] : [])],
    }),
    lang,
  );

export const useSetSurprise = (lang: string) => useRerank((surprise: Surprise) => api.setSurprise(surprise), (data, surprise) => ({ ...data, surprise }), lang);

/** What you started and didn't finish. */
export const useContinue = (lang: string) => useQuery({ queryKey: ["continue", lang], queryFn: () => api.continuing(lang), staleTime: 15_000 });

export const useTaste = (lang: string) => useQuery({ queryKey: ["taste", lang], queryFn: () => api.taste(lang), staleTime: 60_000 });

/** Up next beside a video or episode, and after a text: the next in its series, more from its source, similar topics. */
export const useRelated = (id: number, n = 8) =>
  useQuery({ queryKey: ["related", id, n], queryFn: () => api.related(id, n), staleTime: 60_000, enabled: Number.isFinite(id) && id > 0 });

// The grammar reference ships inside the app (frontend/src/generated/grammar, written by `lingo grammar export`), one
// small file per language loaded when its page opens: instant, and it works offline on the computer and the phone.
// Only the part about you (what the tutor noticed you still slip on) comes from the computer.
const GRAMMAR_FILES = import.meta.glob<{ default: Omit<GrammarReference, "weak_spots"> }>("../generated/grammar/*.json");

export type GrammarState =
  | { isPending: true; isError: false; data: undefined; error: null }
  | { isPending: false; isError: true; data: undefined; error: Error }
  | { isPending: false; isError: false; data: GrammarReference; error: null };

export function useGrammarReference(lang: string): GrammarState {
  const base = useQuery({
    queryKey: ["grammar-static", lang],
    queryFn: async () => {
      const load = GRAMMAR_FILES[`../generated/grammar/${lang}.json`];
      if (!load) throw new ApiError(404, `no grammar reference for '${lang}' yet`);
      return (await load()).default;
    },
    staleTime: Infinity,
    gcTime: Infinity,
    enabled: Boolean(lang),
    retry: false,
  });
  const weak = useQuery({
    queryKey: ["grammar-weak", lang],
    queryFn: () => api.grammarWeakSpots(lang),
    staleTime: 5 * 60_000,
    enabled: Boolean(lang) && base.isSuccess,
    retry: false, // offline: the page simply shows no weak spots
  });
  if (base.isError) return { isPending: false, isError: true, data: undefined, error: base.error };
  if (!base.data) return { isPending: true, isError: false, data: undefined, error: null };
  return { isPending: false, isError: false, data: { ...base.data, weak_spots: weak.data?.weak_spots ?? [] }, error: null };
}
