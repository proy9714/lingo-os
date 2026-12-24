import type {
  ContinueList,
  DismissAbout,
  DismissReason,
  Interest,
  Interests,
  Surprise,
  Wish,
  Annotation,
  ContentItem,
  Opinion,
  VoiceList,
  CatalogLanguage,
  StartingPoint,
  WordMove,
  SearchKind,
  SearchState,
  PlaylistListName,
  PlaylistPage,
  SavedPlaylist,
  SavedPlaylistChange,
  HistoryImportReport,
  ImportHistory,
  FeedPage,
  DifficultyResult,
  GrammarReference,
  TasteSummary,
  PoolStatus,
  TutorTopic,
  Evidence,
  TranscriptData,
  AddedDocument,
  SyncActivity,
  SyncProblems,
  SyncStatus,
  ContentSource,
  Job,
  ReportRow,
  ScrapeRun,
  GrammarRow,
  RecordingRoom,
  ShadowAttempt,
  ShadowClip,
  ShadowLineProgress,
  ShadowSource,
  ShadowText,
  SpeechTiming,
  TutorMessage,
  TutorMode,
  TutorOptions,
  TutorSession,
  TutorSessionRow,
  MangaPageData,
  MangaScanResult,
  MangaVocabWord,
  AiStatus,
  AiUsage,
  AiProviders,
  WhisperSettings,
  ContextGloss,
  GrammarBreakdown,
  ReaderPage,
  UpNext,
  RelatedList,
  Language,
  LevelOverview,
  LookupResult,
  ManualLogInput,
  WordDetail,
  WordListItem,
  WordState,
  WordStatus,
  Overview,
  RecentSession,
  Settings,
  SystemStatus,
  TodayStats,
  TrackerFlag,
  TrackerImportSummary,
  FeedShelf,
  LevelFilter,
  LibraryState,
  Shelf,
  WordModel,
  WordProgress,
  PodcastSearchResult,
  PodcastShow,
  ShowsToTryState,
  TextSearch,
} from "./types";

import { flush } from "../sync/outbox";
import { offlineAnswer, remember } from "../sync/offline";
import type { FileState } from "../local/file-sync";
import type { Ability, WorkRequest } from "../local/work-requests";
import type { Pack } from "../sync/packs";
import { getPageImage } from "../sync/packs";
import type { RpcResult } from "../sync/remote";
import { formMessage, type RpcForm, UploadTooBig } from "../sync/upload";
import { blobUrl, HubError, OfflineError, remoteConfig, reportReachable, rpc, rpcForm, useSyncState, withTimeout } from "../sync/remote";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// On the computer the API runs on this same computer. When it can't be reached (stopped, or still starting) requests
// fail fast with ApiError(0) instead of hanging, saved answers are shown where there are some, and the API is checked
// every 15 seconds so the app picks up again by itself once it answers.
const REQUEST_MS = 20_000;
const SLOW_REQUEST_MS = 120_000; // things that legitimately take long: packs, AI answers, searches, imports
const API_RECHECK_MS = 15_000;
let apiRecheck: number | null = null;

function apiLost() {
  reportReachable(false);
  if (apiRecheck !== null) return;
  apiRecheck = window.setInterval(() => {
    void fetch("/api/health", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) return;
        if (apiRecheck !== null) window.clearInterval(apiRecheck);
        apiRecheck = null;
        reportReachable(true);
      })
      .catch(() => undefined);
  }, API_RECHECK_MS);
}

function timeoutFor(path: string, method: string): number {
  if (/^\/api\/(packs|ai|tutor|search|playlists|imports|data|discover|level)/.test(path)) return SLOW_REQUEST_MS;
  return method === "GET" ? REQUEST_MS : SLOW_REQUEST_MS;
}

// The phone's own copy of your data (local/phone.ts, docs/SYNC.md): loaded only on a phone, so the computer's
// browser never downloads it.
const localCopy = () => import("../local/phone");
function storedFlag(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
/** This device keeps its own copy: a paired phone, or a phone used on its own (same rule as local/phone.ts). */
export function usesLocalCopy(): boolean {
  return storedFlag("lingo.local.off") !== "1" && (Boolean(remoteConfig()) || storedFlag("lingo.local.standalone") === "1");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  if (remoteConfig() || usesLocalCopy()) return remoteRequest<T>(path, init);
  const method = (init?.method ?? "GET").toUpperCase();
  const controller = new AbortController();
  const outer = init?.signal;
  if (outer) outer.addEventListener("abort", () => controller.abort(), { once: true });
  let response: Response;
  try {
    response = await withTimeout(
      fetch(path, { ...init, signal: controller.signal, headers: { "Content-Type": "application/json", ...init?.headers } }),
      timeoutFor(path, method),
      () => controller.abort(),
    );
  } catch (error) {
    if (outer?.aborted) throw error; // cancelled by the page, not a connection problem
    return unreachable<T>(method, path, init?.body);
  }
  // Vite's dev proxy answers 500/502/503/504 without JSON while the API isn't running. The API's own 5xx answers are
  // JSON ({"detail": ...}): YouTube, a podcast feed or the AI provider failed, not the connection, so they're shown as
  // that error and never flip the app into "can't reach Lingo OS".
  const proxied = response.status >= 500 && !response.headers.get("content-type")?.includes("json");
  if (proxied) return unreachable<T>(method, path, init?.body);
  if (useSyncState.getState().online === false) reportReachable(true);
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const body = (await response.json()) as { detail?: unknown };
      if (typeof body.detail === "string") detail = body.detail;
      else if (Array.isArray(body.detail)) {
        detail = body.detail.map((d: { msg?: string }) => d.msg ?? "invalid value").join("; ");
      }
    } catch {
      // keep statusText
    }
    throw new ApiError(response.status, detail);
  }
  const data = (await response.json()) as T;
  if (method === "GET") remember(path, data);
  return data;
}

/** The API can't be reached: answer from what's saved in this browser when possible, else fail at once. */
async function unreachable<T>(method: string, path: string, rawBody?: RequestInit["body"]): Promise<T> {
  apiLost();
  const url = new URL(path, window.location.origin);
  // reading only: pages, lists and transcripts of what's downloaded, and dictionary lookups in saved dictionaries
  if (method === "GET" || url.pathname === "/api/nlp/lookup") {
    const body = typeof rawBody === "string" ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
    try {
      return (await offlineAnswer(method, url.pathname, url.searchParams, body)) as T;
    } catch {
      // nothing saved for this
    }
  }
  throw new ApiError(0, "Can't reach Lingo OS on this computer. Is it running?");
}

/** The phone answering from its own copy: said plainly when it takes too long, never a page that loads for good. */
function inTime<T>(work: Promise<T>, ms: number): Promise<T> {
  return withTimeout(work, ms).catch((error: unknown) => {
    if (error instanceof Error && error.message === "timed out") throw new ApiError(0, "This is taking too long. Try again in a moment.");
    throw error;
  });
}

const json = (body: unknown): RequestInit["body"] => JSON.stringify(body);

/** What only this phone answers, with what JSON can't carry (a recording, a callback); undefined when it can't. */
async function onPhone<T>(method: string, path: string, body: Record<string, unknown> | null, ms: number): Promise<T | undefined> {
  const local = await localCopy();
  try {
    return (await inTime(local.localAnswer(method, path, new URLSearchParams(), body), ms))?.data as T | undefined;
  } catch (error) {
    if (error instanceof local.LocalApiError) throw new ApiError(error.status, error.message);
    throw error;
  }
}

/** On the phone: the same API, through the encrypted channel to the laptop; offline answers come from packs. */
async function remoteRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const url = new URL(path, "http://hub");
  const method = (init?.method ?? "GET").toUpperCase();
  const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null;
  const query = Object.fromEntries(url.searchParams);
  let contentGid: string | null = null;
  if (usesLocalCopy()) {
    // answered from the phone's own copy when it can (and its changes sync to the computer later)
    const local = await localCopy();
    try {
      const found = await inTime(local.localAnswer(method, url.pathname, url.searchParams, body), timeoutFor(url.pathname, method));
      if (found) return found.data as T;
    } catch (error) {
      if (error instanceof local.LocalApiError) throw new ApiError(error.status, error.message);
      throw error;
    }
    if (!remoteConfig()) throw new ApiError(0, "The phone can't do this on its own yet. A computer you pair (optional, under Settings) can do it for you.");
    // the computer may number this item differently: name it by its global id
    const m = url.pathname.match(/^\/api\/(?:content|manga|packs|shadow\/items)\/(-?\d+)/);
    const about = m ? Number(m[1]) : typeof body?.content_item_id === "number" ? body.content_item_id : null;
    if (about !== null) contentGid = await local.gidOf(about);
  }
  // a key typed here is this phone's own: never sent to the computer, not even while the phone's copy isn't ready or is off
  if (url.pathname === "/api/ai/keys") throw new ApiError(0, "This phone's copy of your data isn't ready, so the key wasn't saved. Try again once the first sync has finished.");
  try {
    const result = await rpc(method, url.pathname, Object.keys(query).length ? query : null, body, url.pathname.startsWith("/api/packs") ? 180_000 : 30_000, contentGid);
    if (result.status >= 400) {
      const detail = (result.json as { detail?: unknown } | undefined)?.detail;
      throw new ApiError(result.status, typeof detail === "string" ? detail : `Request failed (${result.status})`);
    }
    // ... and its answers name items by theirs: put this phone's numbers in
    const data = (result.json !== undefined && usesLocalCopy()
      ? await (await localCopy()).withLocalIds(url.pathname, result.json)
      : (result.json ?? result.text)) as T;
    if (method === "GET") remember(url.pathname + url.search, data);
    void flush().catch(() => undefined); // back in reach: send what was queued
    return data;
  } catch (error) {
    if (!(error instanceof OfflineError)) throw error;
    if (usesLocalCopy()) {
      // out of reach: what the phone can work out itself (its suggestions, your level) comes from its copy
      const local = await localCopy();
      try {
        const found = await local.localAnswer(method, url.pathname, url.searchParams, body, true);
        if (found) return found.data as T;
      } catch (failure) {
        if (failure instanceof local.LocalApiError) throw new ApiError(failure.status, failure.message);
        throw failure;
      }
    }
    try {
      return (await offlineAnswer(method, url.pathname, url.searchParams, body)) as T;
    } catch (offline) {
      throw new ApiError(0, offline instanceof Error ? offline.message : "Offline");
    }
  }
}

/** The most a phone sends in one upload: the file travels inside one encrypted message, held in the phone's memory. */
const PHONE_UPLOAD_MB = 50;

async function apiFailure(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => ({}))) as { detail?: unknown };
  return new ApiError(response.status, typeof body.detail === "string" ? body.detail : response.statusText);
}

/** A form as the phone's own routes get it; more files under one name are "file", "file-1", "file-2". */
function formBody(form: FormData): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of form) {
    let name = key;
    for (let i = 1; name in body; i++) name = `${key}-${i}`;
    body[name] = value;
  }
  return body;
}

/**
 * Send a file (a multipart form) to the computer's API. A paired phone sends it through the encrypted channel like
 * every other call; `sync`: then fetch what it added into the phone's own copy, so it opens there at once.
 */
async function upload<T>(path: string, form: FormData, opts: { sync?: boolean } = {}): Promise<T> {
  if (usesLocalCopy()) {
    // the phone adds books, PDFs and manga itself; no time limit here: a long one shows how far it is
    const local = await localCopy();
    try {
      const found = await local.localAnswer("POST", path, new URLSearchParams(), formBody(form));
      if (found) return found.data as T;
    } catch (error) {
      if (error instanceof local.LocalApiError) throw new ApiError(error.status, error.message);
      throw error;
    }
  }
  if (remoteConfig()) return uploadFromPhone<T>(path, form, opts);
  if (usesLocalCopy()) throw new ApiError(0, "The phone can't add this file on its own. A computer you pair (optional, under Settings) can add it, and it syncs here.");
  const response = await fetch(path, { method: "POST", body: form });
  if (!response.ok) throw await apiFailure(response);
  return (await response.json()) as T;
}

async function uploadFromPhone<T>(path: string, form: FormData, opts: { sync?: boolean }): Promise<T> {
  let message: RpcForm;
  try {
    message = await formMessage(form, PHONE_UPLOAD_MB * 1024 * 1024);
  } catch (error) {
    if (!(error instanceof UploadTooBig)) throw error;
    throw new ApiError(413, `The phone sends files up to ${PHONE_UPLOAD_MB} MB. Add this one on the computer: it syncs to the phone.`);
  }
  let result: RpcResult;
  try {
    result = await rpcForm(path, message);
  } catch (error) {
    if (error instanceof OfflineError) throw new ApiError(0, "Your computer is out of reach, and adding a file needs it. Try again when it's in reach.");
    if (error instanceof HubError) throw new ApiError(error.status, error.message);
    throw error;
  }
  if (result.status >= 400) {
    const detail = (result.json as { detail?: unknown } | undefined)?.detail;
    throw new ApiError(result.status, typeof detail === "string" ? detail : `Upload failed (${result.status})`);
  }
  if (opts.sync && usesLocalCopy()) await (await localCopy()).syncNow().catch(() => undefined);
  return result.json as T;
}

async function importHistoryHere(code: string, file: File): Promise<HistoryImportReport> {
  if (file.size > 20 * 1024 * 1024) throw new ApiError(413, "CSV files up to 20 MB are supported.");
  const bytes = await file.arrayBuffer();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    text = new TextDecoder("windows-1252").decode(bytes); // an older Excel's
  }
  const local = await localCopy();
  try {
    const found = await local.localAnswer("POST", `/api/languages/${encodeURIComponent(code)}/history`, new URLSearchParams(), { name: file.name, text }, true);
    if (found) return found.data as HistoryImportReport;
  } catch (error) {
    if (error instanceof local.LocalApiError) throw new ApiError(error.status, error.message);
    throw error;
  }
  throw new ApiError(0, "The app's own copy of your data isn't ready yet. Try again in a moment.");
}

export const api = {
  settings: () => request<Settings>("/api/settings"),
  patchSettings: (patch: Partial<Pick<Settings, "active_language" | "goals">>) =>
    request<Settings>("/api/settings", { method: "PATCH", body: json(patch) }),
  languages: () => request<Language[]>("/api/languages"),
  languageCatalog: () => request<CatalogLanguage[]>("/api/languages/catalog"),
  addLanguage: (code: string, variant?: string) =>
    request<{ code: string; added: boolean; installing: boolean }>("/api/languages", { method: "POST", body: json({ code, variant }) }),
  removeLanguage: (code: string) => request<{ removed: boolean }>(`/api/languages/${encodeURIComponent(code)}`, { method: "DELETE" }),
  search: (lang: string, kind: SearchKind, q: string) =>
    request<SearchState>("/api/search", { method: "POST", body: json({ lang, kind, q }) }),
  searchSuggest: (lang: string, kind: SearchKind, q: string) =>
    request<{ q: string; suggestions: string[] }>(`/api/search/suggest?${new URLSearchParams({ lang, kind, q })}`),
  searchResults: (id: string) => request<SearchState>(`/api/search/${encodeURIComponent(id)}`),
  /** The next page from every provider that has more (one request per provider and page, however often it's asked). */
  searchMore: (id: string) => request<SearchState>(`/api/search/${encodeURIComponent(id)}/more`, { method: "POST" }),
  /** A YouTube playlist's videos in order, a page at a time (a saved one is read from the app, without the network). */
  playlist: (lang: string, id: string, offset = 0, extra: { after?: number; limit?: number } = {}) =>
    request<PlaylistPage>(
      `/api/playlists/${encodeURIComponent(id)}?${new URLSearchParams({
        lang,
        offset: String(offset),
        ...(extra.after !== undefined ? { after: String(extra.after) } : {}),
        ...(extra.limit !== undefined ? { limit: String(extra.limit) } : {}),
      })}`,
    ),
  /** A pasted link to a playlist or a channel: the playlist to open for it. */
  openList: (lang: string, link: string) =>
    request<{ playlist_id: string }>("/api/playlists/open", { method: "POST", body: JSON.stringify({ lang, link }) }),
  /** Save the whole playlist to Watch later or Favourites (`saved: false` takes it off that list; off both, it's gone). */
  savePlaylist: (lang: string, id: string, saved = true, list: PlaylistListName = "later") =>
    request<SavedPlaylistChange>(`/api/playlists/${encodeURIComponent(id)}/save`, {
      method: "POST",
      body: json({ lang, saved, list }),
    }),
  /** Your saved playlists, or those on one list. */
  savedPlaylists: (lang: string, list?: PlaylistListName) =>
    request<{ playlists: SavedPlaylist[] }>(`/api/playlists?${new URLSearchParams({ lang, ...(list ? { list } : {}) })}`),
  podcastShows: (lang: string) => request<{ shows: PodcastShow[] }>(`/api/podcasts?lang=${encodeURIComponent(lang)}`),
  podcastSearch: (lang: string, q: string) =>
    request<{ results: PodcastSearchResult[] }>(`/api/podcasts/search?lang=${encodeURIComponent(lang)}&q=${encodeURIComponent(q)}`),
  podcastSubscribe: (lang: string, feedUrl: string) =>
    request<PodcastShow & { added: number; collection_id: number }>("/api/podcasts/subscribe", { method: "POST", body: json({ lang, feed_url: feedUrl }) }),
  podcastUnsubscribe: (id: number) => request<{ unsubscribed: boolean }>(`/api/podcasts/${id}`, { method: "DELETE" }),
  podcastEpisodes: (id: number, offset = 0) =>
    request<{ show: PodcastShow; total: number; items: ContentItem[]; next_offset: number | null }>(`/api/podcasts/${id}/episodes?offset=${offset}`),
  /** `measured` (from the phone): episodes whose level it worked out; `followed`: a show was just followed. */
  podcastRefresh: (lang: string, force = false, followed = false) =>
    request<{ added: number; errors: string[]; measured?: number }>("/api/podcasts/refresh", { method: "POST", body: json({ lang, force, followed }) }),
  podcastSuggestions: (lang: string) => request<ShowsToTryState>(`/api/podcasts/suggestions?lang=${encodeURIComponent(lang)}`),
  podcastFindSuggestions: (lang: string, force = false) =>
    request<ShowsToTryState>("/api/podcasts/suggestions", { method: "POST", body: json({ lang, force }) }),
  podcastDismiss: (lang: string, feedUrl: string, dismissed = true) =>
    request<ShowsToTryState>("/api/podcasts/dismiss", { method: "POST", body: json({ lang, feed_url: feedUrl, dismissed }) }),
  /** An episode found by searching, as an item to play. */
  podcastEpisode: (lang: string, feedUrl: string, guid: string) =>
    request<ContentItem>("/api/podcasts/episode", { method: "POST", body: json({ lang, feed_url: feedUrl, guid }) }),
  podcastTry: (lang: string, feedUrl: string, guid: string) =>
    request<ContentItem>("/api/podcasts/try", { method: "POST", body: json({ lang, feed_url: feedUrl, guid }) }),
  /** What the phone needs to keep an episode offline; answered by the phone itself (local/podcast-extras.ts). */
  podcastEpisodePack: (id: number) => request<{ item: ContentItem; url: string; bytes: number | null; mime: string }>(`/api/podcasts/episode/${id}/pack`),
  wordProgress: (id: number) => request<WordProgress>(`/api/vocab/words/${id}/progress`),
  wordModel: (lang: string) => request<WordModel>(`/api/vocab/model?lang=${encodeURIComponent(lang)}`),
  setWordModel: (prefs: Partial<WordModel["preferences"]>) =>
    request<Pick<WordModel, "preferences">>("/api/vocab/model", { method: "PUT", body: json(prefs) }),
  wordMoves: (lang: string) => request<{ at: string | null; moves: WordMove[] }>(`/api/vocab/moves?lang=${encodeURIComponent(lang)}`),
  languageStart: (code: string) => request<StartingPoint>(`/api/languages/${encodeURIComponent(code)}/start`),
  setLanguageLevel: (code: string, level: string) =>
    request<StartingPoint>(`/api/languages/${encodeURIComponent(code)}/level`, { method: "PUT", body: json({ level }) }),
  setLanguageExam: (code: string, exam: { exam: string; level: string; passed_on?: string } | null) =>
    request<StartingPoint>(`/api/languages/${encodeURIComponent(code)}/exam`, {
      method: "PUT",
      body: json(exam ?? { exam: null }),
    }),
  setLanguageBaseline: (code: string, hours: number) =>
    request<StartingPoint>(`/api/languages/${encodeURIComponent(code)}/baseline`, { method: "PUT", body: json({ hours }) }),
  /** A CSV of what you watched before. A paired phone sends it to its computer; alone or out of reach, it reads it itself
   * (local/tracker.ts): the same rows are the same sessions, so importing on both counts nothing twice. */
  importHistory: async (code: string, file: File) => {
    if (usesLocalCopy() && (!remoteConfig() || useSyncState.getState().online === false)) return importHistoryHere(code, file);
    const form = new FormData();
    form.append("file", file);
    return upload<HistoryImportReport>(`/api/languages/${encodeURIComponent(code)}/history`, form, { sync: true });
  },
  importHistoryList: (code: string) => request<ImportHistory>(`/api/languages/${encodeURIComponent(code)}/history`),
  setLanguageVariant: (code: string, variant: string) =>
    request<{ variant: string }>(`/api/languages/${encodeURIComponent(code)}`, { method: "PATCH", body: json({ variant }) }),
  today: (lang: string) => request<TodayStats>(`/api/stats/today?lang=${encodeURIComponent(lang)}`),
  overview: () => request<Overview>("/api/stats/overview"),
  recent: (lang: string, limit = 8) =>
    request<RecentSession[]>(`/api/activity/recent?lang=${encodeURIComponent(lang)}&limit=${limit}`),
  logManual: (input: ManualLogInput) =>
    request<{ client_uuid: string; minutes: number; date: string }>("/api/activity/manual", {
      method: "POST",
      body: json(input),
    }),
  systemStatus: () => request<SystemStatus>("/api/system/status"),
  importTracker: (path?: string) =>
    request<TrackerImportSummary>("/api/imports/tracker", { method: "POST", body: json(path ? { path } : {}) }),
  trackerFlags: () => request<TrackerFlag[]>("/api/imports/tracker/flags"),
  countFlag: (entryId: string) =>
    request<{ counted: string }>(`/api/imports/tracker/flags/${encodeURIComponent(entryId)}/count`, {
      method: "POST",
    }),

  // Phase 1
  annotate: (lang: string, text: string) =>
    request<Annotation>("/api/nlp/tokenize", { method: "POST", body: json({ lang, text }) }),
  lookup: (input: { lang: string; lemma: string; reading?: string; pos?: string; forms?: string[]; record?: boolean; content_item_id?: number | null }) =>
    request<LookupResult>("/api/nlp/lookup", { method: "POST", body: json(input) }),
  setStatus: (input: {
    lang: string;
    lemma: string;
    reading?: string;
    pos?: string;
    status: WordStatus;
    save?: boolean;
    context?: { sentence: string; surface?: string; locator?: string; content_item_id?: number };
  }) => request<WordState>("/api/vocab/status", { method: "POST", body: json(input) }),
  words: (params: { lang: string; status?: string; q?: string; limit?: number; offset?: number }) => {
    const query = new URLSearchParams(
      Object.entries(params)
        .filter(([, value]) => value !== undefined && value !== "")
        .map(([key, value]) => [key, String(value)]),
    );
    return request<{ total: number; items: WordListItem[] }>(`/api/vocab/words?${query}`);
  },
  word: (id: number) => request<WordDetail>(`/api/vocab/words/${id}`),
  patchWord: (id: number, patch: { status?: WordStatus; note?: string; gloss?: string }) =>
    request<WordState>(`/api/vocab/words/${id}`, { method: "PATCH", body: json(patch) }),
  vocabSummary: (lang: string) => request<Record<string, number>>(`/api/vocab/summary?lang=${encodeURIComponent(lang)}`),
  levelOverview: (lang: string) => request<LevelOverview>(`/api/level/${encodeURIComponent(lang)}/overview`),

  // Phase 2
  content: (
    lang: string,
    q = "",
    shelf: Shelf = "watch",
    opts: { state?: LibraryState; offset?: number; limit?: number } = {},
  ) =>
    request<{ total: number; items: ContentItem[] }>(
      `/api/content?lang=${encodeURIComponent(lang)}&shelf=${shelf}&state=${opts.state ?? "all"}&limit=${opts.limit ?? 120}` +
        `&offset=${opts.offset ?? 0}${q ? `&q=${encodeURIComponent(q)}` : ""}`,
    ),
  feed: (lang: string, shelf: FeedShelf, offset = 0, limit = 24, level?: LevelFilter) =>
    request<FeedPage>(
      `/api/feed?lang=${encodeURIComponent(lang)}&shelf=${shelf}&offset=${offset}&limit=${limit}${level ? `&level=${level}` : ""}`,
    ),
  contentItem: (id: number) => request<ContentItem>(`/api/content/${id}`),
  /** The item without noting that you opened it. */
  contentPeek: (id: number) => request<ContentItem>(`/api/content/${id}?peek=true`),
  addYouTube: (lang: string, url: string) =>
    request<ContentItem>("/api/content/youtube", { method: "POST", body: json({ lang, url }) }),
  scanMedia: () => request<{ added: string[]; with_subtitles: number; problems: string[]; folder: string }>("/api/content/scan", { method: "POST" }),
  transcript: (id: number) => request<TranscriptData>(`/api/content/${id}/transcript`),
  fetchCaptions: (id: number) => request<ContentItem>(`/api/content/${id}/captions`, { method: "POST" }),
  evidence: (lang: string) => request<Evidence>(`/api/content/evidence?lang=${encodeURIComponent(lang)}`),
  startHistory: (lang?: string) =>
    request<{ job_id: number }>("/api/content/history/fetch", { method: "POST", body: json(lang ? { lang } : {}) }),
  heartbeat: (body: {
    lang: string;
    activity: string;
    session: string;
    seconds: number;
    content_item_id?: number;
    position_ms?: number;
    duration_ms?: number;
  }) => request<{ session_id: number; active_seconds: number }>("/api/activity/heartbeat", { method: "POST", body: json(body) }),
  stopSession: (session: string) => request<{ stopped: boolean }>("/api/activity/stop", { method: "POST", body: json({ session }) }),

  // Phase 3
  recommend: (lang: string, n = 12) => request<UpNext>(`/api/recommend?lang=${encodeURIComponent(lang)}&n=${n}`),
  related: (id: number, n = 8) => request<RelatedList>(`/api/content/${id}/related?n=${n}`),
  uploadDocument: (lang: string, file: File) => {
    const form = new FormData();
    form.append("lang", lang);
    form.append("file", file);
    return upload<AddedDocument>("/api/content/upload", form, { sync: true });
  },
  translation: (id: number) =>
    request<{ to: string; available: boolean; source: "youtube" | "ai" | null; reason: string | null; cues: { start_ms: number; end_ms: number; text: string }[] }>(
      `/api/content/${id}/translation?to=en`,
    ),
  job: (id: number) => request<Job>(`/api/jobs/${id}`),
  transcribe: (id: number) => request<{ job_id: number }>(`/api/content/${id}/transcribe`, { method: "POST" }),
  whisper: () => request<WhisperSettings>("/api/whisper"),
  chooseWhisper: (model: string | null) => request<WhisperSettings>("/api/whisper", { method: "PUT", body: json({ model }) }),
  downloadWhisper: (model: string) =>
    request<WhisperSettings>("/api/whisper/download", { method: "POST", body: json({ model }) }),
  recommendSeen: (ids: number[], surface: string) =>
    request<{ counted: number }>("/api/recommend/seen", { method: "POST", body: json({ ids, surface }) }),
  restoreBackup: async (file: File) => {
    // replacing the computer's data stays on the computer (the hub refuses /api/data); the phone restores its own copy
    if (remoteConfig() || usesLocalCopy()) {
      throw new ApiError(0, "Restore a computer's backup on that computer. The phone restores its own backups under Settings → Backups.");
    }
    const form = new FormData();
    form.append("file", file);
    const response = await fetch("/api/data/import", { method: "POST", body: form });
    if (!response.ok) throw await apiFailure(response);
    return (await response.json()) as {
      restored: boolean;
      previous_data: string;
      downloading: string[];
      manifest: { created_at: string; languages: string[]; words: number; sessions: number };
    };
  },
  addArticle: (lang: string, url: string) =>
    request<AddedDocument>("/api/content/article", { method: "POST", body: json({ lang, url }) }),
  addText: (lang: string, title: string, text: string) =>
    request<AddedDocument>("/api/content/text", { method: "POST", body: json({ lang, title, text }) }),
  pageList: (id: number) => request<{ total: number; pages: { n: number; title: string | null }[] }>(`/api/content/${id}/pages`),
  /** Inside every text on your shelves, or (searchInItem) one book. */
  searchTexts: (lang: string, q: string) => request<TextSearch>(`/api/content/search?lang=${encodeURIComponent(lang)}&q=${encodeURIComponent(q)}`),
  searchInItem: (id: number, q: string, offset = 0) => request<TextSearch>(`/api/content/${id}/search?q=${encodeURIComponent(q)}&offset=${offset}`),
  /** On the phone: take a book or volume off it, with its file. */
  deleteText: async (id: number) => {
    const result = await request<{ deleted: boolean }>(`/api/content/${id}`, { method: "DELETE" });
    for (const path of mediaCache.keys()) if (path.startsWith(`/api/manga/${id}/`) || path.startsWith(`/api/content/${id}/`)) mediaCache.delete(path);
    return result;
  },
  /** `peek`: fetched ahead, it doesn't become the page you're on */
  readerPage: (id: number, page: number, peek = false) => request<ReaderPage>(`/api/content/${id}/page/${page}${peek ? "?peek=true" : ""}`),
  readProgress: (id: number, page: number, total: number) =>
    request<{ ok: boolean }>(`/api/content/${id}/read-progress`, { method: "POST", body: json({ page, total }) }),
  dismiss: (id: number, dismissed = true, reason?: DismissReason) =>
    request<{ ok: boolean; about?: DismissAbout }>(`/api/content/${id}/dismiss`, { method: "POST", body: json({ dismissed, reason }) }),
  ttsVoices: (lang: string) => request<VoiceList>(`/api/tts/voices?lang=${encodeURIComponent(lang)}`),
  saveTts: (body: { engine?: "neural" | "device"; lang?: string; voice?: string }) =>
    request<{ engine: "neural" | "device" }>("/api/tts/settings", { method: "PUT", body: json(body) }),
  saveForLater: (id: number, later = true) =>
    request<ContentItem>(`/api/content/${id}/later`, { method: "POST", body: json({ later }) }),
  markWatched: (id: number, watched = true) =>
    request<ContentItem>(`/api/content/${id}/watched`, { method: "POST", body: json({ watched }) }),
  setOpinion: (id: number, opinion: Opinion | null) =>
    request<ContentItem>(`/api/content/${id}/opinion`, { method: "POST", body: json({ opinion }) }),

  // Phase 4
  aiStatus: () => request<AiStatus>("/api/ai/status"),
  aiUsage: () => request<AiUsage>("/api/ai/usage"),
  aiProviders: () => request<AiProviders>("/api/ai/providers"),
  aiChoose: (body: { provider?: string; models?: Record<string, Partial<Record<"fast" | "smart", string | null>>> }) =>
    request<AiProviders>("/api/ai/choice", { method: "PUT", body: json(body) }),
  aiSaveKey: (provider: string, key: string) => request<AiProviders>("/api/ai/keys", { method: "PUT", body: json({ provider, key }) }),
  /** The custom provider: any OpenAI-compatible API, by its address and model. */
  aiSaveCustom: (baseUrl: string, model: string) =>
    request<AiProviders>("/api/ai/custom", { method: "PUT", body: json({ base_url: baseUrl, model }) }),
  aiModels: (provider: string) => request<{ provider: string; models: string[] }>(`/api/ai/models?provider=${encodeURIComponent(provider)}`),
  aiTest: () => request<{ ok: boolean; provider: string; model: string }>("/api/ai/test", { method: "POST" }),
  aiGloss: (body: { lang: string; sentence: string; surface: string; lemma: string; pos?: string; reading?: string }) =>
    request<ContextGloss>("/api/ai/gloss", { method: "POST", body: json(body) }),
  aiGrammar: (lang: string, sentence: string) =>
    request<GrammarBreakdown>("/api/ai/grammar", { method: "POST", body: json({ lang, sentence }) }),

  // Phase 5
  mangaInbox: () => request<{ folder: string; ocr_available: boolean }>("/api/manga/inbox"),
  mangaScan: () => request<MangaScanResult>("/api/manga/scan", { method: "POST" }),
  /** One .zip or .cbz; on the phone also a volume's pictures picked together with its .mokuro file. */
  mangaUpload: (lang: string, files: File[]) => {
    const form = new FormData();
    form.append("lang", lang);
    for (const file of files) form.append("file", file);
    return upload<MangaScanResult>("/api/manga/upload", form, { sync: true });
  },
  mangaPage: (id: number, page: number, peek = false) => request<MangaPageData>(`/api/manga/${id}/page/${page}${peek ? "?peek=true" : ""}`),
  mangaVocab: (id: number) =>
    request<{ item_id: number; total_unknown: number; words: MangaVocabWord[] }>(`/api/manga/${id}/vocab?limit=120`),
  fixBlock: (blockId: number, lines: string[]) =>
    request<{ id: number; text: string }>(`/api/manga/blocks/${blockId}`, { method: "PUT", body: json({ lines }) }),
  mangaOcr: (id: number) => request<{ job_id: number }>(`/api/manga/${id}/ocr`, { method: "POST" }),

  // work asked of a computer, and whole files between devices (docs/PEERS.md)
  workRequests: (itemId?: number) =>
    request<{ requests: WorkRequest[]; abilities: Record<string, Ability> }>(`/api/work-requests${itemId === undefined ? "" : `?item_id=${itemId}`}`),
  askForWork: (itemId: number, what: string) => request<WorkRequest>("/api/work-requests", { method: "POST", body: json({ item_id: itemId, what }) }),
  workRequestAction: (id: number, action: "cancel" | "retry") => request<WorkRequest>(`/api/work-requests/${id}/${action}`, { method: "POST" }),
  itemFile: (itemId: number) => request<FileState>(`/api/files/${itemId}`),
  keepItemFile: (itemId: number, keep: boolean) => request<FileState>(`/api/files/${itemId}/keep`, { method: keep ? "POST" : "DELETE" }),

  // Phases 6–7
  tutorOptions: (lang: string) => request<TutorOptions>(`/api/tutor/options?lang=${encodeURIComponent(lang)}`),
  tutorTopics: (lang: string) => request<TutorTopic[]>(`/api/tutor/recent-items?lang=${encodeURIComponent(lang)}`),
  tutorSessions: (lang: string) => request<TutorSessionRow[]>(`/api/tutor/sessions?lang=${encodeURIComponent(lang)}`),
  tutorSession: (id: number) => request<TutorSession>(`/api/tutor/sessions/${id}`),
  tutorStart: (body: { lang: string; mode: TutorMode; scenario?: string; content_item_id?: number }) =>
    request<TutorSession>("/api/tutor/sessions", { method: "POST", body: json(body) }),
  /** The tutor's reply as it's written (laptop only: through the phone channel, replies come whole). */
  tutorSayStream: async (
    id: number,
    text: string,
    inputMode: "text" | "voice",
    onDelta: (piece: string) => void,
  ): Promise<{ user: TutorMessage; assistant: TutorMessage; simplified: boolean }> => {
    if (usesLocalCopy()) {
      // this phone's own conversation: the reply is heard as it's written (the callback stays within the app)
      type Reply = { user: TutorMessage; assistant: TutorMessage; simplified: boolean };
      const own = await onPhone<Reply>("POST", `/api/tutor/sessions/${id}/messages`, { text, input_mode: inputMode, on_delta: onDelta }, 180_000);
      if (own) return own;
    }
    if (remoteConfig()) return api.tutorSay(id, text, inputMode);
    const response = await fetch(`/api/tutor/sessions/${id}/messages/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: json({ text, input_mode: inputMode }),
    });
    if (!response.ok || !response.body) throw new ApiError(response.status, response.statusText);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const line = buffer.slice(0, end).replace(/^data: ?/, "");
        buffer = buffer.slice(end + 2);
        end = buffer.indexOf("\n\n");
        if (!line) continue;
        const event = JSON.parse(line) as {
          delta?: string;
          error?: string;
          done?: { user: TutorMessage; assistant: TutorMessage; simplified: boolean };
        };
        if (event.delta) onDelta(event.delta);
        if (event.error) throw new ApiError(503, event.error);
        if (event.done) return event.done;
      }
      if (done) throw new ApiError(0, "The reply stopped before it was finished.");
    }
  },
  tutorSay: (id: number, text: string, inputMode: "text" | "voice") =>
    request<{ user: TutorMessage; assistant: TutorMessage; simplified: boolean }>(`/api/tutor/sessions/${id}/messages`, {
      method: "POST",
      body: json({ text, input_mode: inputMode }),
    }),
  tutorEnd: (id: number) => request<{ ended: boolean; review_job: number | null }>(`/api/tutor/sessions/${id}/end`, { method: "POST" }),
  /** The feedback again, for a conversation held on this phone. */
  tutorReview: (id: number) => request<TutorSession>(`/api/tutor/sessions/${id}/review`, { method: "POST" }),
  tutorGrammar: (lang: string) => request<GrammarRow[]>(`/api/tutor/grammar?lang=${encodeURIComponent(lang)}`),
  shadowClips: (lang: string) => request<ShadowClip[]>(`/api/shadow/clips?lang=${encodeURIComponent(lang)}`),
  shadowSources: (lang: string, q = "") =>
    request<ShadowSource[]>(`/api/shadow/sources?lang=${encodeURIComponent(lang)}${q ? `&q=${encodeURIComponent(q)}` : ""}`),
  shadowItemProgress: (itemId: number) => request<ShadowLineProgress[]>(`/api/shadow/items/${itemId}`),
  shadowClip: (id: number) => request<ShadowClip>(`/api/shadow/clips/${id}`),
  shadowCreate: (body: { lang: string; text: string; content_item_id?: number; cue_id?: number; start_ms?: number; end_ms?: number }) =>
    // (a line's number is this device's own: a phone names the line by its time instead)
    request<ShadowClip>("/api/shadow/clips", { method: "POST", body: json(usesLocalCopy() ? { ...body, cue_id: undefined } : body) }),
  shadowFavorite: (id: number, favorite: boolean) =>
    request<ShadowClip>(`/api/shadow/clips/${id}`, { method: "PATCH", body: json({ favorite }) }),
  shadowDelete: (id: number) => request<{ deleted: boolean }>(`/api/shadow/clips/${id}`, { method: "DELETE" }),
  shadowTexts: (lang: string, q = "") =>
    request<ShadowText[]>(`/api/shadow/texts?lang=${encodeURIComponent(lang)}${q ? `&q=${encodeURIComponent(q)}` : ""}`),
  shadowText: (id: number) => request<ShadowText & { language: string; lines: string[]; more: boolean }>(`/api/shadow/texts/${id}`),
  shadowRoom: () => request<RecordingRoom>("/api/shadow/recordings"),
  shadowClearRecordings: () => request<RecordingRoom>("/api/shadow/recordings", { method: "DELETE" }),
  shadowDeleteRecording: (attempt: number) => request<{ deleted: boolean }>(`/api/shadow/attempts/${attempt}/audio`, { method: "DELETE" }),
  /** A recording kept on this phone. */
  shadowRecording: async (attempt: number): Promise<Blob> => {
    const audio = await onPhone<Blob>("GET", `/api/shadow/attempts/${attempt}/audio`, null, REQUEST_MS);
    if (!audio) throw new ApiError(404, "This recording is on the device that made it.");
    return audio;
  },
  /** What speech recognition heard, on a phone that can't record at the same time: scored without a recording. */
  shadowHeard: (id: number, heard: string, durationMs: number) =>
    request<ShadowAttempt>(`/api/shadow/clips/${id}/attempts`, { method: "POST", body: json({ heard, duration_ms: durationMs }) }),
  shadowAttempt: async (id: number, audio: Blob, durationMs: number, heard: string, timing: SpeechTiming | null = null) => {
    if (usesLocalCopy()) {
      const own = await onPhone<ShadowAttempt>("POST", `/api/shadow/clips/${id}/attempts`, { audio, duration_ms: durationMs, heard, timing }, SLOW_REQUEST_MS);
      if (own) return own;
    }
    const form = new FormData();
    const type = audio.type.split(";")[0] || "audio/webm";
    form.append("audio", new File([audio], `attempt.${type.split("/")[1] ?? "webm"}`, { type }));
    form.append("duration_ms", String(durationMs));
    form.append("heard", heard);
    return upload<ShadowAttempt>(`/api/shadow/clips/${id}/attempts`, form);
  },

  // Phase 8
  discoverRun: (lang?: string) =>
    request<{ job_id: number }>("/api/discover/run", { method: "POST", body: json(lang ? { lang } : {}) }),
  discoverStatus: () => request<{ job: Job | null; runs: ScrapeRun[] }>("/api/discover/status"),
  discoverPool: (lang: string) => request<PoolStatus>(`/api/discover/pool?lang=${encodeURIComponent(lang)}`),
  dailyRefresh: (lang: string) =>
    request<{ language: string; ran: boolean; date: string }>("/api/discover/daily", { method: "POST", body: json({ lang }) }),
  topUp: (lang: string, opts: { force?: boolean; shelf?: FeedShelf; atEnd?: boolean } = {}) =>
    request<PoolStatus>("/api/discover/top-up", {
      method: "POST",
      body: json({ lang, force: Boolean(opts.force), shelf: opts.shelf, at_end: Boolean(opts.atEnd) }),
    }),
  rateDifficulty: (id: number, value: number | null) =>
    request<DifficultyResult>(`/api/content/${id}/difficulty`, { method: "PUT", body: json({ value }) }),
  continuing: (lang: string) => request<ContinueList>(`/api/continue?lang=${encodeURIComponent(lang)}`),
  interests: (lang: string) => request<Interests>(`/api/interests?lang=${encodeURIComponent(lang)}`),
  setInterest: (body: { lang: string; kind: Interest["kind"]; name: string; wish: Wish | null }) =>
    request<Interests>("/api/interests", { method: "PUT", body: json(body) }),
  setSurprise: (surprise: Surprise) => request<{ surprise: Surprise }>("/api/interests/surprise", { method: "PUT", body: json({ surprise }) }),
  taste: (lang: string) => request<TasteSummary>(`/api/taste?lang=${encodeURIComponent(lang)}`),
  grammarReference: (lang: string) => request<GrammarReference>(`/api/tutor/reference/${encodeURIComponent(lang)}`),
  grammarWeakSpots: (lang: string) =>
    request<Pick<GrammarReference, "language" | "weak_spots">>(`/api/tutor/reference/${encodeURIComponent(lang)}/weak-spots`),
  setDiscoverAuto: (enabled: boolean) =>
    request<{ enabled: boolean }>("/api/discover/auto", { method: "PUT", body: json({ enabled }) }),
  sources: (lang: string) => request<ContentSource[]>(`/api/sources?lang=${encodeURIComponent(lang)}`),
  setSource: (id: number, enabled: boolean) =>
    request<{ enabled: boolean }>(`/api/sources/${id}`, { method: "PATCH", body: json({ enabled }) }),
  evolveRun: (noLlm = false) => request<{ job_id: number }>("/api/evolve/run", { method: "POST", body: json({ no_llm: noLlm }) }),
  evolveStatus: () => request<{ job: Job | null }>("/api/evolve/status"),
  reports: () => request<ReportRow[]>("/api/reports"),
  reportText: async (path: string) => {
    if (remoteConfig()) return request<string>(`/api/reports/file?path=${encodeURIComponent(path)}`);
    const response = await fetch(`/api/reports/file?path=${encodeURIComponent(path)}`);
    if (!response.ok) throw new ApiError(response.status, "Could not load the report");
    return response.text();
  },
};

export const mangaImage = (id: number, page: number) => `/api/manga/${id}/image/${page}`;
export const bookCover = (id: number) => `/api/content/${id}/cover`;
export const attemptAudio = (id: number) => `/api/shadow/attempts/${id}/audio`;

/** An image or audio URL that works on the laptop (served directly) and on the phone (fetched through sync). */
const mediaCache = new Map<string, Promise<string>>();
export function mediaUrl(path: string): Promise<string> {
  if (!remoteConfig() && !usesLocalCopy()) return Promise.resolve(path);
  let pending = mediaCache.get(path);
  if (!pending) {
    pending = (usesLocalCopy() ? localMedia(path) : Promise.resolve(undefined))
      .then((here) => here ?? remoteMedia(path));
    pending.catch(() => mediaCache.delete(path));
    mediaCache.set(path, pending);
  }
  return pending;
}

/** A picture or sound kept on this phone itself. */
async function localMedia(path: string): Promise<string | undefined> {
  const url = new URL(path, "http://hub");
  const found = await (await localCopy()).localAnswer("GET", url.pathname, url.searchParams, null).catch((error: unknown) => {
    if (remoteConfig()) return undefined; // the computer may have it
    throw error;
  });
  return found?.data instanceof Blob ? URL.createObjectURL(found.data) : undefined;
}

/** One the paired computer has: under its global id, as the two number items differently. */
async function remoteMedia(path: string): Promise<string> {
  if (!remoteConfig()) throw new ApiError(404, "media unavailable");
  const item = path.match(/^\/api\/(?:content|manga)\/(\d+)\//);
  const gid = item && usesLocalCopy() ? await (await localCopy()).gidOf(Number(item[1])) : null;
  return rpc("GET", path, null, null, 60_000, gid)
      .then((r) => {
        if (r.status >= 400 || !r.b64) throw new ApiError(r.status, "media unavailable");
        return blobUrl(r.b64, r.type ?? "application/octet-stream");
      })
      .catch(async (error: unknown) => {
        const page = path.match(/^\/api\/manga\/(\d+)\/image\/(\d+)$/); // a manga page saved for offline
        const saved = page ? await getPageImage(Number(page[1]), Number(page[2])) : undefined;
        if (saved) return URL.createObjectURL(saved);
        throw error;
      });
}

// Automatic backups on the computer (docs/SYNC.md, phase 7)
export interface BackupLast {
  at: string;
  ok: boolean;
  ok_at?: string;
  path?: string;
  name?: string;
  bytes?: number;
  removed?: number;
  error?: string | null;
}

export interface BackupSchedule {
  every_hours: number;
  folder: string | null;
  keep: number;
  default_folder: string;
  folder_used: string;
  last: BackupLast | null;
  next_at: string | null;
}

export interface BackupFile {
  name: string;
  path: string;
  folder: string;
  bytes: number;
  mine: boolean;
  kind: "computer" | "phone" | null;
  created_at: string | null;
  app_version?: string | null;
  languages?: string[];
  words?: number | null;
  error: string | null;
}

export interface Backups {
  schedule: BackupSchedule;
  backups: BackupFile[];
}

export const backupsApi = {
  get: () => request<Backups>("/api/data/backups"),
  setSchedule: (change: { every_hours?: number; folder?: string; reset_folder?: boolean; keep?: number }) =>
    request<Backups>("/api/data/backups/schedule", { method: "PUT", body: json(change) }),
  run: () => request<BackupLast>("/api/data/backups/run", { method: "POST" }),
  restore: (path: string) =>
    request<{ restored: boolean; manifest: { created_at: string }; downloading: string[] }>("/api/data/backups/restore", {
      method: "POST",
      body: json({ path }),
    }),
};

// Sync files and a shared folder, on the computer (docs/SYNC.md, phase 6)
export interface SyncFolder {
  path: string | null;
  protected: boolean;
  files_read: number;
  last: { at: string; ok: boolean; applied?: number; sent?: number; waiting?: number; error?: string } | null;
}

export interface SyncFileResult {
  applied: number;
  duplicates: number;
  errors: unknown[];
  from: string;
  made_at: string;
  entries: number;
}

const passphraseHeader = (passphrase: string) => {
  const bytes = new TextEncoder().encode(passphrase);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function failure(response: Response): Promise<Error> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body.detail === "string") return new Error(body.detail);
  } catch {
    // not JSON
  }
  return new Error(response.statusText || `error ${response.status}`);
}

export const syncFilesApi = {
  folder: () => request<SyncFolder>("/api/sync/folder"),
  setFolder: (path: string | null, passphrase: string | null) =>
    request<SyncFolder>("/api/sync/folder", { method: "PUT", body: json({ path, passphrase }) }),
  runFolder: () =>
    request<{ applied: number; sent: number; read_files: number; waiting: string[] }>("/api/sync/folder/run", { method: "POST" }),
  /** A sync file with all your changes (the computer's whole log), as bytes and the name to save it under. */
  exportFile: async (passphrase: string | null) => {
    const response = await fetch("/api/sync/file/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: json({ passphrase }) });
    if (!response.ok) throw await failure(response);
    const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "lingo.lingosync";
    return { name, data: new Uint8Array(await response.arrayBuffer()), entries: Number(response.headers.get("X-Lingo-Entries") ?? 0) };
  },
  importFile: async (file: Blob, passphrase: string | null): Promise<SyncFileResult> => {
    const headers: Record<string, string> = { "Content-Type": "application/octet-stream" };
    if (passphrase) headers["X-Lingo-Passphrase"] = passphraseHeader(passphrase);
    const response = await fetch("/api/sync/file/import", { method: "POST", headers, body: file });
    if (!response.ok) throw await failure(response);
    return (await response.json()) as SyncFileResult;
  },
};

// Phase 9: phone sync (laptop side)
export const syncApi = {
  status: () => request<SyncStatus>("/api/sync/status"),
  activity: () => request<SyncActivity>("/api/sync/activity"),
  problems: () => request<SyncProblems>("/api/sync/problems"),
  clearProblems: () => request<SyncProblems>("/api/sync/problems", { method: "DELETE" }),
  enable: (enabled: boolean) => request<SyncStatus>("/api/sync/enable", { method: "POST", body: json({ enabled }) }),
  pair: (name: string) =>
    request<{ device_id: string; expires: string; qr: string; addresses: string[] }>("/api/sync/pair", { method: "POST", body: json({ name }) }),
  remove: (id: string) => request<{ removed: boolean }>(`/api/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setAddresses: (addresses: string[]) => request<SyncStatus>("/api/sync/addresses", { method: "PUT", body: json({ addresses }) }),
  pack: (itemId: number) => request<Pack>(`/api/packs/${itemId}`),
};
