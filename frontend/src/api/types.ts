// Mirrors the FastAPI responses (backend/app/api). Generated types replace this in a later phase.

export interface Language {
  code: string;
  name: string;
  native_name: string;
  accent_color: string;
  writing_mode: string;
  enabled: boolean;
  variant: string;
  variant_label: string;
  locale: string;
  direction: "ltr" | "rtl";
  accent_ink: string;
  script: string;
  spaced: boolean;
  level_alt: string | null;
}

/**
 * One search result. Every result a provider returns stays in the list: `state` says whether it has been checked yet,
 * and `rank`/`pick` only order and mark it (backend services/search.py).
 */
export interface SearchResult {
  /** the same video or article from two providers has one key and is listed once */
  key: string;
  provider: string;
  /** other providers that found it too */
  also: string[];
  /** its place in its provider's own list */
  position: number;
  /** "playlist": a whole YouTube playlist (not measured itself: it opens on its own page) */
  state: "measuring" | "ready" | "no_captions" | "failed" | "other_language" | "unchecked" | "playlist";
  error: string | null;
  title: string;
  url: string | null;
  site: string | null;
  image: string | null;
  snippet: string | null;
  video_id: string | null;
  channel: string | null;
  duration_sec: number | null;
  /** set for a playlist result */
  playlist_id: string | null;
  /** when it came out, if that's known */
  published: string | null;
  /** a podcast show, or with `guid` one of its episodes */
  feed_url: string | null;
  guid: string | null;
  /** a podcast's level before it's in the app: measured from its transcript, or the one it names */
  level: { coverage: number | null; band: string | null; basis: "measured" | "label"; named: string | null } | null;
  /** how many videos the playlist has, when YouTube says */
  video_count: number | null;
  /** a video whose picture stands for the playlist */
  thumbnail_video: string | null;
  /** a playlist you've saved (to Watch later, Favourites or both: see `lists`) */
  saved: boolean;
  /** the lists a saved playlist is on */
  lists: PlaylistListName[];
  /** relevance × fit for your level × taste; null while its level is still being checked */
  rank: number | null;
  /** right for your level and not seen yet: marked, never moved or filtered */
  pick: boolean;
  reasons: string[];
  item: {
    id: number;
    type: string;
    kind: "video" | "reading" | "podcast";
    title: string;
    creator: string | null;
    source: string;
    external_id: string | null;
    duration_sec: number | null;
    word_count: number | null;
    coverage: number | null;
    band: string | null;
    estimated: boolean;
    expected_unknown: number | null;
    image: string | null;
    site: string | null;
    watched: boolean;
    speech_wpm: number | null;
  } | null;
}

/** One place a search asks (your library, YouTube, the news, Wikipedia), answering on its own time. */
export interface SearchProvider {
  name: string;
  label: string;
  state: "running" | "done" | "failed";
  error: string | null;
  count: number;
  /** it has more pages to give */
  more: boolean;
  ms: number | null;
  /** still running after a few seconds */
  slow: boolean;
}

export type SearchKind = "video" | "article" | "podcast";

export interface SearchState {
  id: string;
  language: string;
  kind: SearchKind;
  query: string;
  /** what an English word is called in the language: searched in its place */
  also_searched: string | null;
  results: SearchResult[];
  /** results whose language and level are still being checked */
  pending: number;
  /** providers still fetching */
  running: number;
  providers: SearchProvider[];
  /** no provider has more to give */
  exhausted: boolean;
  /** your taste has been taken into account in `rank` */
  ranked: boolean;
  timing: { first_result_ms: number | null; elapsed_ms: number };
}

/** Where a whole playlist can be saved: Watch later, Favourites (or both). */
export type PlaylistListName = "later" | "favourites";

/** One video of a playlist, at its place in it (from 1); `item` once the video is in the app. */
export interface PlaylistEntry {
  index: number;
  video_id: string;
  title: string;
  channel: string | null;
  duration_sec: number | null;
  item: {
    id: number;
    coverage: number | null;
    band: string | null;
    estimated: boolean;
    expected_unknown: number | null;
    watched: boolean;
    progress: number;
    transcript_kind: string | null;
    captions: string | null;
    /** saved to Watch later on its own too */
    later: boolean;
  } | null;
}

/** How far you've got through a saved playlist, and its level so far (from the videos checked). */
export interface PlaylistSummary {
  videos: number;
  watched: number;
  /** videos whose level has been checked */
  measured: number;
  /** mean share of known words in the checked videos */
  coverage: number | null;
  bands: Record<string, number>;
  /** the first video you haven't watched, in the playlist's order */
  next: { id: number; title: string; video_id: string; index: number; progress: number } | null;
}

/** A page of a YouTube playlist (services/playlists.py): a saved one is read from the app, another from YouTube. */
export interface PlaylistPage {
  playlist_id: string;
  url: string;
  title: string;
  channel: string | null;
  channel_url: string | null;
  /** how many videos YouTube says it has */
  count: number | null;
  thumbnail_video: string | null;
  /** on Watch later, Favourites or both */
  saved: boolean;
  lists: PlaylistListName[];
  saved_at: string | null;
  summary: PlaylistSummary | null;
  /** the levels of the next videos are being checked in the background */
  measuring: boolean;
  entries: PlaylistEntry[];
  offset: number;
  more: boolean;
}

/** What saving a playlist to a list (or taking it off) answers: its first page once saved; taken off, what's left. */
export interface SavedPlaylistChange extends Partial<PlaylistPage> {
  playlist_id: string;
  saved: boolean;
  lists: PlaylistListName[];
  /** videos new to the app */
  added?: number;
  /** taken off: how many videos it has */
  videos?: number;
}

/** A playlist saved to Watch later, Favourites or both. */
export interface SavedPlaylist {
  playlist_id: string;
  url: string;
  title: string;
  channel: string | null;
  lists: PlaylistListName[];
  count: number | null;
  thumbnail_video: string | null;
  saved_at: string | null;
  summary: PlaylistSummary;
}

export interface WordMove {
  lexeme_id: number;
  lemma: string;
  reading: string;
  from: "learning" | "familiar" | "known";
  to: "learning" | "familiar" | "known";
  /** up: it stuck; down: you kept looking it up */
  direction: "up" | "down";
  days: number;
  times: number;
  lookups?: number;
  status: string;
}

/** Where one word stands, in plain words (GET /api/vocab/words/{id}/progress). */
export interface WordProgress {
  lexeme_id: number;
  status: string;
  source: "manual" | "auto" | "test" | "sync";
  since: string;
  days_met: number;
  lookups: number;
  strength: "new" | "growing" | "strong";
  recall: number;
  stability_days: number;
  next: "familiar" | "known" | null;
  message: string;
}

export type WordPace = "cautious" | "balanced" | "eager";

export interface WordModel {
  preferences: { auto: boolean; pace: WordPace };
  fitted: { g: number; lapse: number; labels: number; words: number; loss_default: number; loss_fitted: number; fitted_at: string } | null;
  defaults: { g: number; b: number; lapse: number };
}

export interface ExamOption {
  id: string;
  name: string;
  levels: { id: string; label: string; level: string }[];
}

export interface StartingPoint {
  language: string;
  self_level: string | null;
  levels: string[];
  exam: { exam: string; name: string; level_id: string; label: string; level: string; passed_on?: string } | null;
  exams: ExamOption[];
  /** true only while a new learner has nothing yet: a level is chosen once, then the app works it out */
  can_choose_level: boolean;
  guess: LevelGuess | null;
  baseline_hours: number;
  imported_baseline_hours: number;
  tracked_hours: number;
  imported_session_hours: number;
  has_start: boolean;
}

export interface HistoryImportReport {
  format: "simple" | "immersion-tracker";
  file: string;
  status: "imported" | "unchanged" | "missing";
  rows: number;
  imported: number;
  already_present: number;
  duplicates: number;
  errors: string[];
  videos: number;
  time_only_rows: number;
  analysis_job: number | null;
}

export interface ImportHistory {
  imports: { id: number; file: string; rows: number; imported: number; skipped: number; errors: number; at: string; format: string }[];
  videos: { watched: number; analysed: number; no_captions: number; waiting: number };
  job: Job | null;
}

export interface CatalogLanguage {
  code: string;
  name: string;
  native_name: string;
  speakers_millions: number;
  accent: string;
  accent_ink: string;
  direction: "ltr" | "rtl";
  script: string;
  available: boolean;
  added: boolean;
  variant: string;
  variants: { id: string; label: string }[];
  download_mb: number;
  has_dictionary: boolean;
  installing: boolean;
  install: { id: number; status: string; progress: number; result: Record<string, unknown> | null; error: string | null } | null;
}

export interface Settings {
  active_language: string | null;
  goals: Record<string, number>;
  tracker_path: string | null;
}

export interface DayMinutes {
  date: string;
  minutes: number;
}

export interface TodayStats {
  language: string;
  date: string;
  today_minutes: number;
  /** Seconds today by kind, for the pie on the immersion time; missing from an older computer. */
  today_split?: { watching: number; reading: number; podcasts: number; other: number };
  goal_minutes: number;
  last7: DayMinutes[];
  last_session: { date: string; title: string | null; minutes: number; day_minutes: number } | null;
}

export interface HoursEstimate {
  /** "hours only", or "chosen level" when the level you picked (or an exam) puts you further than your hours. */
  basis: string;
  start_label?: string | null;
  position_hours?: number;
  confidence: string;
  divisor: number;
  adjusted_hours: number;
  level: number;
  level_label: string;
  max_level: number;
  next_level: number | null;
  next_level_adjusted_hours: number | null;
  hours_to_next_level: number;
  progress_to_next: number;
  words_prior: number;
}

export interface LanguageOverview {
  language: string;
  total_hours: number;
  baseline_hours: number;
  tracked_hours: number;
  sessions: number;
  content_items: number;
  active_days: number;
  first_session_date: string | null;
  last_session_date: string | null;
  monthly: { month: string; hours: number }[];
  by_modality_hours: Record<string, number>;
  estimate: HoursEstimate;
}

export interface Overview {
  languages: LanguageOverview[];
}

export interface RecentSession {
  id: number;
  activity: string;
  modality: string;
  tracking: "auto" | "manual" | "import";
  title: string | null;
  started_at: string;
  minutes: number;
}

export interface ManualLogInput {
  language: string;
  activity: string;
  minutes: number;
  day?: string;
  title?: string;
  notes?: string;
}

export interface TrackerFlag {
  entry_id: string;
  language: string;
  date: string;
  title: string;
  minutes?: number;
  reason: string;
}

export interface TrackerFileResult {
  language: string;
  file: string;
  status: "imported" | "unchanged" | "missing";
  rows: number;
  imported: number;
  already_present: number;
  duplicates: TrackerFlag[];
  errors: string[];
}

export interface TrackerImportSummary {
  folder: string;
  files: TrackerFileResult[];
  goals_imported: Record<string, number> | null;
}

// ---------------------------------------------------------------- Phase 1: words, lookups, level

export type TokenStatus = "none" | "new" | "likely" | "learning" | "familiar" | "known" | "ignored";
export type WordStatus = "seen" | "learning" | "familiar" | "known" | "ignored";

export interface AnnotatedToken {
  start: number;
  end: number;
  word: boolean;
  lemma: string;
  display: string;
  reading: string;
  pos: string;
  learnable: boolean;
  forms: string[];
  rank: number | null;
  status: TokenStatus;
  p: number | null;
  ruby?: [string, string][]; // Japanese furigana: (text, reading) pieces, reading "" over kana
}

export interface Annotation {
  language: string;
  tokens: AnnotatedToken[];
  sentences: { start: number; end: number }[];
  summary: { words: number; running_words?: number; known_share: number | null; new_words: number };
}

export interface WordState {
  lexeme_id: number;
  language: string;
  lemma: string;
  reading: string;
  pos: string;
  rank: number | null;
  status: WordStatus | null;
  p_known: number | null;
  saved: boolean;
  lookups: number | null;
  user_gloss: string | null;
  user_note: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  contexts: number;
}

export interface WordContext {
  id: number;
  surface: string;
  sentence: string;
  locator: string | null;
  created_at: string;
}

export interface DictEntry {
  dictionary: string;
  term: string;
  reading: string;
  pos: string[];
  glosses: string[];
  note: string | null;
  via_inflection: boolean;
}

export interface LookupResult {
  lemma: string;
  reading: string;
  pos: string;
  rank: number | null;
  model_p: number;
  state: WordState | null;
  contexts: WordContext[];
  entries: DictEntry[];
  inflections: { form: string; lemma: string; rules: string[] }[];
  missing_dictionary?: boolean;
  compound?: { part: string; term: string; gloss: string | null }[]; // German: a compound the dictionary doesn't list
}

export interface WordListItem {
  lexeme_id: number;
  lemma: string;
  reading: string;
  pos: string;
  rank: number | null;
  status: WordStatus;
  p_known: number;
  saved: boolean;
  lookups: number;
  user_gloss: string | null;
  /** the meaning you kept, else the first sense in your dictionaries (one line); null without either */
  definition: string | null;
  last_seen_at: string | null;
  contexts: number;
  latest_sentence: string | null;
}

export interface WordDetail extends WordState {
  contexts_list: WordContext[];
}

export interface Profile {
  language: string;
  version: number;
  r50: number;
  k: number;
  vocab_size: number;
  level: string | null;
  level_alt: string | null;
  confidence: number;
  updated_at: string;
}

/** The app's best guess of your level: always a range with a confidence, never one exact number. */
export interface LevelGuess {
  level: string | null;
  level_low: string | null;
  level_high: string | null;
  /** The language's own scale (JLPT for Japanese). */
  alt: string | null;
  alt_low: string | null;
  alt_high: string | null;
  words: number;
  words_low: number;
  words_high: number;
  confidence: number;
  updated_at: string;
  /** What it started from: the level you chose, an exam, a test an older version had, or your hours only. */
  start_kind: string;
  start_label: string | null;
  hours_since: number | null;
  /** Videos and texts you were comfortable with that it rests on, and how many of them you rated. */
  items_used: number;
  items_rated: number;
}

export interface LevelOverview {
  language: string;
  profile: Profile | null;
  guess: LevelGuess | null;
  hours_estimate: HoursEstimate;
}

// ---------------------------------------------------------------- Phase 2: library, player, listening

export interface VoiceOption {
  id: string;
  name: string;
  gender: string;
  locale: string;
}

export interface VoiceList {
  language: string;
  engine: "neural" | "device";
  voice: string | null;
  voices: VoiceOption[];
  error: string | null;
}

/** What you thought of something while watching, reading or listening (the thumbs beside it). */
export type Opinion = "like" | "dislike";

export interface ContentItem {
  id: number;
  published_at?: string | null;
  collection_id?: number | null;
  language: string;
  type: string;
  title: string;
  creator: string | null;
  source: string;
  url: string | null;
  external_id: string | null;
  local_path: string | null;
  duration_sec: number | null;
  status: string;
  progress: number;
  position_ref: string | null;
  analysis_status: string;
  last_opened_at: string | null;
  metadata: Record<string, unknown>;
  times_watched: number;
  last_watched_at: string | null;
  transcript_kind: string | null;
  coverage: number | null;
  expected_unknown: number | null;
  band: string | null;
  speech_wpm: number | null;
  word_count: number | null;
  page_count: number | null;
  difficulty: number | null;
  estimated: number;
}

export interface TranscriptCue {
  id: number;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  tokens: AnnotatedToken[];
}

export interface TranscriptData {
  item: ContentItem;
  cues: TranscriptCue[];
  summary: Annotation["summary"] | null;
}

export interface WhisperSettings {
  model: string | null;
  models: { id: string; label: string; size_mb: number; downloaded: boolean; repo: string }[];
  /** The latest model download (Settings → Transcription → Download), for its progress or why it failed. */
  download: { job_id: number; model: string; status: Job["status"]; progress: number; error: string | null } | null;
}

export interface Job {
  id: number;
  kind: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: number;
  result: Record<string, unknown> | null;
  error: string | null;
}

export interface Evidence {
  videos_watched: number;
  videos_analysed: number;
  content_words_heard: number;
  lemmas_heard: number;
  lemmas_heard_10_plus: number;
  lemmas_heard_3_to_9: number;
  vocabulary_needed: number | null;
  coverage_target: number;
  job: Job | null;
}

export interface SystemCheck {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

export interface SystemStatus {
  version: string;
  ok: boolean;
  device_id: string;
  data_dir: string;
  checks: SystemCheck[];
}

// ---------------------------------------------------------------- Phase 3: reading, Up Next

/** Suggestion shelves: Watch (videos, local audio), Listen (podcasts), Read, and Manga (library only). */
export type FeedShelf = "watch" | "listen" | "read";
export type Shelf = FeedShelf | "manga";
export type PickKind = "video" | "podcast" | "reading" | "manga";

/** A podcast you follow (backend services/podcasts.py). */
export interface PodcastShow {
  id: number;
  title: string;
  author: string | null;
  feed_url: string;
  image: string | null;
  description: string | null;
  link?: string | null;
  subscribed: boolean;
  episodes: number;
  listened: number;
  latest: string | null;
}

export interface PodcastSearchResult {
  title: string;
  author: string | null;
  feed_url: string;
  image: string | null;
  genre: string | null;
  episodes: number | null;
  following: boolean;
  /** made for learners or for native speakers */
  audience?: "learner" | "native";
}

/** A show you don't follow, suggested at your level with an episode to start with (services/podcast_suggestions.py). */
export interface ShowToTry extends Omit<PodcastSearchResult, "following"> {
  /** measured from an episode's transcript, or named by the show; null when nothing says */
  level: { coverage: number | null; band: string | null; basis: "measured" | "label"; named: string | null } | null;
  episode: { guid: string; title: string; published: string | null; duration_sec: number | null; image: string | null };
}

export interface ShowsToTryState {
  shows: ShowToTry[];
  searched_at: string | null;
  /** it's time to look for others */
  due: boolean;
  waiting_for_wifi: boolean;
}

/** A suggestion's score taken apart (backend recommend.explain). */
export interface PickExplain {
  fit: number;
  confidence: number;
  taste: number;
  parts: Record<string, number>;
  weights: Record<string, number>;
  /** closeness to what you enjoyed (0–1) */
  topic?: number;
  explore: boolean;
}

export interface UpNextPick {
  id: number;
  type: string;
  kind: PickKind;
  explain?: PickExplain;
  title: string;
  creator: string | null;
  source: string;
  external_id: string | null;
  duration_sec: number | null;
  word_count: number | null;
  status: string;
  progress: number | null;
  coverage: number | null;
  i1_score: number | null;
  band: string | null;
  expected_unknown: number | null;
  learning_words: number;
  watched: number;
  score: number;
  reasons: string[];
  estimated?: boolean;
  level_basis?: string | null;
  url?: string | null;
  origin?: string;
  image?: string | null;
  site?: string | null;
  /** saved to watch, read or listen to later */
  later?: boolean;
  /** made for learners or for native speakers (backend services/variety.py) */
  audience?: "learner" | "native";
  /** documentary, interview, news, vlog, lesson, talk … when it can be told */
  format?: string | null;
  /** what it is about: history, cooking … when it can be told (backend services/subjects.py) */
  subject?: string | null;
  /** off your level, shown on purpose: a challenge above it, or easy practice */
  reach?: "challenge" | "easy" | null;
  /** in an Up next list: why it follows (the next in the series, more from the source, a similar topic, or just good for you) */
  related?: "next" | "owner" | "topic" | "for_you";
}

/** Why something was hidden (backend services/feedback.py). */
export type DismissReason = "this" | "channel" | "subject" | "format" | "hard" | "easy" | "seen";
/** The channel, subject and format of what was hidden, to name them when asking why. */
export type DismissAbout = Record<"channel" | "subject" | "format", string | null>;

export type Wish = "more" | "less" | "never";
export interface Interest {
  kind: "subject" | "format" | "channel";
  name: string;
  wish: Wish;
}
export type Surprise = "familiar" | "balanced" | "surprising";
/** What you said you want more of, less of or never, and what can be chosen from (backend services/preferences.py). */
export interface Interests {
  language: string;
  interests: Interest[];
  subjects: string[];
  formats: string[];
  surprise: Surprise;
}

/** What you started and didn't finish (backend recommend.continuing). */
export interface ContinueList {
  language: string;
  items: UpNextPick[];
}

/** Up next beside a video or episode and after a text (backend recommend.related). */
export interface RelatedList {
  item_id: number;
  language: string;
  items: UpNextPick[];
}

/** Which part of the library: everything, watched, what you added or opened, saved for later. */
export type LibraryState = "all" | "watched" | "mine" | "later";

/** The level filter on the suggestion pages (backend recommend.LEVEL_FILTER). */
export type LevelFilter = "easy" | "right" | "hard";

/** One page of a shelf's suggestions (infinite scroll). */
export interface FeedPage {
  language: string;
  shelf: "watch" | "read";
  total: number;
  items: UpNextPick[];
  next_offset: number | null;
  estimated?: number;
}

/** How many suggestions each shelf has, and the background search that keeps them topped up. */
export interface PoolStatus {
  language: string;
  auto: boolean;
  pools: { watch: number; read: number };
  estimated?: number;
  targets: { watch: number; read: number };
  low: ("watch" | "read")[];
  searching: boolean;
  job: Job | null;
  last_search_at: string | null;
  youtube_refused: boolean;
  /** a phone on mobile data: it looks for new content by itself on Wi-Fi only */
  waiting_for_wifi?: boolean;
  next_auto_at: string | null;
  queued?: boolean;
  reason?: string;
}

export interface TutorTopic {
  id: number;
  title: string;
  type: string;
  creator: string | null;
  kind: "video" | "reading";
  last_at: string | null;
}

export interface UpNext {
  language: string;
  available: number;
  picks: UpNextPick[];
}

export interface ReaderParagraph {
  seq: number;
  locator: string;
  text: string;
  tokens: AnnotatedToken[];
  image?: string; // a picture from the article, shown between the paragraphs
}

export interface ReaderPage {
  item: ContentItem;
  page: number;
  pages: number;
  title: string | null;
  paragraphs: ReaderParagraph[];
  summary: Annotation["summary"] | null;
}

export interface AddedDocument extends ContentItem {
  analysing_in_background: boolean;
}

// ---------------------------------------------------------------- Phase 4: AI explanations

export type AiTaskStatus =
  | { enabled: true; provider: string; kind: string; model: string; local_only: boolean }
  | { enabled: false; reason: string; local_only: boolean };

export interface AiStatus {
  context: AiTaskStatus;
  grammar: AiTaskStatus;
}

export interface AiProvider {
  id: string;
  label: string;
  kind: string;
  key_env: string | null;
  key_url: string | null;
  has_key: boolean;
  key_hint: string | null;
  defaults: Record<"fast" | "smart", string>;
  models: Record<"fast" | "smart", string>;
  chosen: Partial<Record<"fast" | "smart", string>>;
  /** The provider set up in Settings: any OpenAI-compatible API, by address and model. */
  custom?: boolean;
  base_url?: string;
  model?: string;
  local?: boolean;
}

export interface AiProviders {
  selected: string; // "auto" or a provider id
  active: string | null; // the provider answering now, if any
  local_only: boolean;
  providers: AiProvider[];
  /** On a phone: whether it can keep a key, and whether a paired computer's AI steps in without one. */
  phone?: { secure: boolean; computer: boolean };
}

export interface AiMeta {
  provider: string;
  model: string;
  cached: boolean;
}

export interface ContextGloss extends AiMeta {
  meaning: string;
  sense: number;
  note: string;
  translation: string;
  fitting_sense: string | null;
}

export interface GrammarBreakdown extends AiMeta {
  translation: string;
  literal: string;
  parts: { text: string; gloss: string; role: string }[];
  points: { name: string; explanation: string; level: string }[];
}

export interface AiUsage {
  days: number;
  calls: number;
  cost: number | null;
  cache_hits: number;
  tasks: { task: string; calls: number; ok: number; tokens_in: number; tokens_out: number; cost: number | null; avg_ms: number }[];
}

// ---------------------------------------------------------------- Phase 5: manga

export interface MangaBlock {
  id: number;
  seq: number;
  box: [number, number, number, number];
  vertical: boolean;
  font_size: number | null;
  lines: { text: string; start: number }[];
  text: string;
  corrected: boolean;
  tokens: AnnotatedToken[];
}

export interface MangaPageData {
  item: ContentItem;
  page: number;
  pages: number;
  width: number;
  height: number;
  ocr: "pending" | "done" | "failed" | "skipped";
  blocks: MangaBlock[];
  summary: Annotation["summary"] | null;
}

/** Places found inside texts; `page` and `seq` say where the reader opens. */
export interface TextSearch {
  q: string;
  total: number;
  items: {
    item: { id: number; type: string; title: string; creator: string | null };
    total: number;
    hits: { page: number; seq: number; locator: string; before: string; match: string; after: string }[];
  }[];
  next_offset: number | null;
}

export interface MangaScanResult {
  folder: string;
  imported: number;
  results: { title: string; status: string; item_id?: number; pages?: number }[];
}

export interface MangaVocabWord {
  lemma: string;
  reading: string;
  display: string;
  pos: string;
  status: TokenStatus;
  rank: number | null;
  count: number;
  first_page: number;
  pages: number;
  example: string;
}

// ---------------------------------------------------------------- Phases 6–7: tutor, shadowing

export type TutorMode = "conversation" | "roleplay" | "content_discussion" | "correction_drill";

export interface TutorScenario {
  id: string;
  title: string;
  setting: string;
  you: string;
  learner: string;
}

export interface TutorOptions {
  status: AiTaskStatus;
  scenarios: TutorScenario[];
  weak_grammar: string[];
  focus_words: string[];
  speech_rate: number;
}

export interface TutorCorrection {
  turn: number;
  original: string;
  corrected: string;
  explanation: string;
  grammar: string;
}

export interface TutorMessage {
  id: number;
  seq: number;
  role: "user" | "assistant";
  input_mode: "voice" | "text" | null;
  text: string;
  coverage: number | null;
  corrections: TutorCorrection[] | null;
  tokens?: AnnotatedToken[];
  created_at: string;
}

export interface TutorSession {
  id: number;
  language_code: string;
  mode: TutorMode;
  scenario: string | null;
  content_item_id: number | null;
  summary_md: string | null;
  postprocessed: number;
  started_at: string;
  ended_at: string | null;
  messages: TutorMessage[];
  speech_rate?: number;
  /** A conversation held on the phone itself: where its feedback is, once it has ended. */
  review?: "running" | "failed" | "missing" | null;
  review_error?: string | null;
}

export interface TutorSessionRow {
  id: number;
  mode: TutorMode;
  scenario: string | null;
  started_at: string;
  ended_at: string | null;
  postprocessed: number;
  summary_md: string | null;
  turns: number;
  title: string | null;
}

export interface GrammarRow {
  key: string;
  title: string;
  level: string | null;
  status: string;
  errors: number;
  successes: number;
  mastery: number;
  last_error_at: string | null;
  example: string | null;
}

export interface ShadowAttempt {
  id: number;
  duration_ms: number;
  heard: string | null;
  similarity: number | null;
  diff: { text: string; ok: boolean }[];
  self_rating: number | null;
  created_at: string;
  /** From a phone: when there was a voice in the recording, and where the recording is (none: null). */
  timing?: SpeechTiming | null;
  audio?: "here" | "elsewhere" | null;
}

export interface SpeechTiming {
  speech_ms: number;
  pauses: number;
  pause_ms: number;
}

/** A text on the phone, to repeat sentence by sentence (GET /api/shadow/texts). */
export interface ShadowText {
  id: number;
  type: string;
  title: string;
  creator: string | null;
  shadowed: number;
}

/** The phone's recordings: how much room they take, and may take. */
export interface RecordingRoom {
  count: number;
  bytes: number;
  limit: number;
}

/** A video or podcast episode with a transcript, to shadow line by line (GET /api/shadow/sources). */
export interface ShadowSource {
  id: number;
  type: string;
  title: string;
  creator: string | null;
  source: string;
  external_id: string | null;
  duration_sec: number | null;
  status: string;
  progress: number;
  image: string | null;
  saved_at: string | null;
  band: string | null;
  coverage: number | null;
  lines: number;
  shadowed: number;
  last_shadowed: string | null;
  why: "in progress" | "saved for later" | "watched" | "suggested";
}

/** One shadowed line of a video or episode (GET /api/shadow/items/{id}). */
export interface ShadowLineProgress {
  cue_id: number | null;
  start_ms: number;
  text?: string;
  clip_id: number;
  attempts: number;
  best: number | null;
}

export interface ShadowClip {
  id: number;
  language: string;
  content_item_id: number | null;
  cue_id: number | null;
  start_ms: number;
  end_ms: number;
  text: string;
  reference_kind: "media" | "tts";
  favorite: boolean;
  practice_count: number;
  created_at: string;
  item_title: string | null;
  item_source: string | null;
  external_id: string | null;
  item_type: string | null;
  best: number | null;
  last_practised: string | null;
  attempts?: ShadowAttempt[];
}

// ---------------------------------------------------------------- Phase 8: discovery, weekly review

export interface ReportRow {
  path: string;
  start: string;
  end: string;
  created_at: string;
  languages: string[];
  minutes: number;
}

export interface ScrapeRun {
  id: number;
  language: string;
  status: string;
  listed: number;
  added: number;
  started_at: string;
  finished_at: string | null;
  errors: string[];
  added_titles: string[];
  stopped_early: boolean;
}

export interface ContentSource {
  id: number;
  kind: string;
  name: string;
  target: string;
  origin: string;
  level_label: string | null;
  enabled: boolean;
  last_fetched_at: string | null;
  last_status: string | null;
  config: { section?: string; note?: string; flags?: string[]; site?: string; youtube?: string | null };
}

// ---------------------------------------------------------------- Phase 9: phone sync

export interface DeviceRow {
  id: string;
  name: string;
  kind: "hub" | "android";
  last_seen_at: string | null;
  paired_at: string;
  revoked_at: string | null;
  events: number;
  packs: number;
}

/** A phone syncing with this computer now, or that just finished (state "done") or went quiet mid-sync. */
export interface SyncActivity {
  syncs: {
    device: string;
    name: string;
    state: "syncing" | "done" | "interrupted";
    fraction: number;
    phase: string;
    seconds_left: number | null;
    seconds: number;
  }[];
}

/** Changes from another device that couldn't be merged on this one (each stays in the change log). */
export interface SyncProblems {
  count: number; // since the list was last cleared
  last_at: string | null;
  recent: { hlc: string; error: string; at?: string }[];
}

export interface SyncStatus {
  data_dir: string | null; // the data a phone pairs with
  temporary: boolean; // a test copy in a temporary folder: don't pair a real phone with it
  allowed: boolean; // false on a test copy (LINGO_PHONE_SYNC=off)
  enabled: boolean;
  running: boolean;
  error: string | null;
  port: number;
  addresses: string[];
  tailscale: string[]; // this laptop's Tailscale addresses, if Tailscale runs here
  extra_addresses: string[]; // addresses you added for syncing away from home
  devices: DeviceRow[];
}

// ---------------------------------------------------------------- grammar reference

export type GrammarKind = "structure" | "verbs" | "contrast" | "summary";

export interface GrammarTable {
  caption?: string;
  head: string[];
  rows: string[][];
}

export interface GrammarExample {
  text: string;
  translation: string;
  note: string | null;
  reading: string | null;
}

export interface GrammarSection {
  number: number;
  id: string;
  title: string;
  kind: GrammarKind;
  level: string;
  tags: string[];
  rule: string | null;
  text: string | null;
  tables: GrammarTable[];
  after: string | null;
  examples: GrammarExample[];
  points: string[];
  tip: string | null;
}

export interface GrammarWeakSpot {
  key: string;
  title: string;
  errors: number;
  mastery: number;
  example: string | null;
  sections: string[];
}

export interface GrammarReference {
  language: string;
  title: string;
  intro: string;
  sections: GrammarSection[];
  weak_spots: GrammarWeakSpot[];
}

// ---------------------------------------------------------------- ratings and taste

export interface DifficultyResult {
  id: number;
  value: number | null;
  label: string | null;
  modality: "listening" | "reading";
  ideal_before: number;
  ideal_after: number;
  ratings: number;
  message: string;
}

export interface TasteSummary {
  language: string;
  signals: number;
  channels: { name: string; affinity: number; evidence: number }[];
  less_of: { name: string; affinity: number }[];
  lengths: { bucket: string; affinity: number }[];
  topics: string[];
  /** topics of what you enjoyed in the last weeks */
  lately?: string[];
  /** formats you finish (documentary, interview, vlog …) and ones you tend to leave */
  formats?: { format: string; affinity: number }[];
  fewer_formats?: { format: string; affinity: number }[];
  /** the same for what things are about */
  subjects?: { subject: string; affinity: number }[];
  fewer_subjects?: { subject: string; affinity: number }[];
  /** the share of your recent time per kind of content: Today's places follow it */
  kinds?: { kind: PickKind; share: number; minutes: number }[];
  /** the share of content made for native speakers the lists aim for (0.3–0.8) */
  native_share?: number;
  /** one place in this many explores something new */
  explore_every?: number;
  calibration: Record<"listening" | "reading", { ideal: number; default: number; ratings: number; counts: Record<string, number> }>;
}
