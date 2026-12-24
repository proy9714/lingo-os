# Every device a full peer: investigation and plan

**Status:** agreed (December 2026), being built phase by phase (see **Phases** below). It takes the goal in
[SYNC.md](SYNC.md) one step further: the computer and the phone each do *everything* on their own, and neither is the
other's hub.

**Decided with the user:**

* **Each device works fully on its own.** Syncing is optional: something you do to share your study between
  devices, never something a device needs in order to work.
* **The heavy work is optional.** Where a phone can't reasonably do something (not enough power, or no library for
  it), it is left out of the phone. It is listed under **Left out of the phone on purpose**, so it isn't mistaken for
  a bug.
* **Two engines, sharing data** (the recommendation below). The computer keeps Python; the phone's TypeScript engine
  becomes complete.

It replaces decision 7 in [ARCHITECTURE.md](ARCHITECTURE.md) ("the laptop is the hub").

## Built so far (December 2026)

* **A phone that works alone.** On its first screen a phone can be used on its own, with no computer ever. Its
  screens answer from its own copy of your data; pairing a computer later is optional and only shares your study. What
  isn't on the phone says so calmly where you'd meet it, and Help lists it (**Left out of the phone on purpose**).
* **Phase A, the language store.** SQLite's own WebAssembly build (`@sqlite.org/sqlite-wasm`) in a module worker, on the
  device's disk through the `opfs-sahpool` VFS (`frontend/src/local/langstore.worker.ts`). The worker and its `.wasm`
  are bundled with the app, so nothing is fetched to open it.
  * **One file per language**, `/<lang>.<ms>.db`. An install writes a new file (journal off, as nothing reads it yet)
    and swaps it in only once complete; lookups keep using the old one meanwhile. A failed install deletes its file.
  * **Removing** a dictionary deletes its file (about 60 ms). At startup, each language keeps its newest complete file
    and anything else (a crash halfway through an install) is deleted.
* **Phase B, in part: dictionaries on the phone.** The phone downloads the same Yomitan zip as the computer and
  compacts it with a port of `structured.py`, checked against the computer's output (`dictionary-cases.json`). Measured
  in Chromium on this laptop:

  | Language | Entries | On disk | Install |
  |---|---|---|---|
  | German | 602,286 | about 170 MB | 22–25 s |
  | Spanish | 1,483,499 | not measured | 36–54 s (4–5 min on a slow connection) |

  Replacing an installed dictionary took 22 s, with lookups answered from the old file throughout.
* **Phase C, in part: podcast search on the phone.** Apple's podcast directory, searched from the device
  (`frontend/src/local/podcasts.ts`). The phone uses the same countries, the same browse (shows for learners and for
  native speakers in turn, the topics changing daily) and the same test of which shows are made for learners. The
  tables come from the computer (`generated/podcasts.ts`), and `podcast-cases.json` checks the answers match. Only the
  words searched for are sent.
* **Phase C, in part: new videos and articles found on the phone** (`frontend/src/local/discover.ts`), when the
  computer is out of reach or there is none. In reach, the computer still does it.
  * **Videos**: YouTube's own search, as its mobile site asks for it (`youtube.ts`, no key and no plugin), with the
    computer's searches from `config/sources.yaml`. Each video is measured from its subtitles before it's suggested;
    the subtitles aren't kept (opening the video fetches them). Ten a run, at most two of one channel.
  * **What's new on the web** (`web-sources.ts`, a port of `services/web_sources.py`): the news about your topics on any
    site, Wikipedia's most-read pages, YouTube's uploads of the week, new podcast episodes once a day
    (`podcast-extras.ts` exploreShows), and new sites, tried out and kept or retired. Found sites sync as
    `content_sources` rows, so one found by any device is read by all.
  * **Articles**: the same feeds as the computer's (`generated/discovery.ts`), each of which can be switched off under
    Settings → New content. A site whose articles keep landing off your level is read less often.
  * **When**: in the background when a list runs low (40 videos, 20 articles), with the computer's waiting times, and
    on Wi-Fi only; "Find more now" also works on mobile data. If YouTube refuses, videos pause for 1 to 12 hours. A run
    used 6 to 11 MB when measured on four languages.
  * What's in another language, has no subtitles or can't be read is left out, and remembered on this phone only.
    `discovery-cases.json` checks the searches, the feed reader and the language test against the computer's answers.
  * **Syncing**: a find is one item on every device. A find's text stays on the phone, so the computer reads a phone's
    articles from their sites (`arrivals.py`) and measures its videos with its own.
* **Searching from the phone** (`web-search.ts`): YouTube, the news, followed sites, Wikipedia, podcast episodes and shows, your library and the texts in it, with the level of each
  page's first eight results worked out (three on mobile data).
* **Word ranks in the app.** Each language's frequency list ships with it (`frontend/public/ranks`, 2.6 MB compressed for
  all 13), so a phone that never met a computer can tell a text's level. A computer's `ranks` pack replaces it.
* **Word forms in the app.** Each language has a table of which word a form belongs to and what kind of word it is
  (`frontend/public/forms`, about 4 MB compressed for all 13), so "geht", "ging" and "gegangen" count as one word on the
  phone too. `lingo phone forms <lang>` (`backend/app/languages/word_forms.py`) makes it from the Wiktionary dictionary and
  its example sentences, read by the computer's own splitter. Japanese and Chinese are split with their table (the
  likeliest way through, as MeCab does it), instead of Lindera, which would add far more to the app. Rarer words and
  readings that depend on the sentence can still differ from the computer's.
* **Opening things straight from the web.** With no computer in reach (or none at all) the phone reads a suggested
  article from its site as you open it, and asks YouTube for a video's details and subtitles itself
  (`frontend/src/local/youtube.ts`, the player request YouTube's own apps make), so videos are added and followed on the
  phone too. No plugin was needed, for this or for search; NewPipeExtractor stays an option for listing whole channels. The phone tells
  "no internet" (`sync/network.ts`, Android's own answer) apart from "the computer isn't in reach" (`sync/remote.ts`).

* **The rest of phases B to D, and F.**
  * **Books, PDFs and manga** (`books.ts`, `epub.ts`, `pdf.ts`, `manga.ts`): the files and their texts lie on the phone's
    disk (OPFS), not in the in-memory database. An item has the same id wherever it's added. `book-search.ts` searches
    inside them as `services/text_search.py` does.
  * **Podcasts** (`podcast-extras.ts`, `podcast-transcripts.ts`): episodes measured from their publisher's transcript, or
    estimated from the show; new shows suggested; episodes downloaded to files by `MediaFilePlugin.java`.
    `podcasts.dismissed.<lang>` syncs; `daily.podcast_*` stays on each device.
  * **YouTube playlists and channels** (`youtube-lists.ts`) and the **Immersion Tracker's CSV** (`tracker.ts`).
  * **AI, the tutor and shadowing** (`ai.ts`, `tutor.ts`, `shadowing.ts`). A key is encrypted with Android's Keystore
    (`SecretPlugin.java`), left out of backups, and put into a request's headers there: the web side can't read it back.
  * **Work requests** (`services/work_requests.py`, `work-requests.ts`): a phone asks for a transcript or for manga text,
    a computer that can do it claims the request, and the result comes back. A request names an item, never an address or
    a command. **Whole files** (`sync/blobs.py`, `file-sync.ts`) travel by their SHA-256.
  * All of this is tested in code and, in part, in a browser. **It hasn't been tried on a real phone yet.**

## Where things stand

The data layer is peer-to-peer already. Every device keeps a full change log, merges the same way and ends up the same
whatever order devices meet in. Entries travel over Wi-Fi, in a file or through a shared folder. Every device backs
itself up (SYNC.md, phases 1–7).

Three things still make the computer a hub:

1. **Language tools and data live only in Python on the computer.** Word splitters and lemmatisers (spaCy, fugashi
   with UniDic, pkuseg, pymorphy), the dictionaries (`dictionaries.db`, 530 MB for German, Spanish and Japanese today)
   and the frequency lists (wordfreq). The phone gets packs of what it needs (`app/sync/phone_packs.py`): word ranks and
   the computer's last ranking.
2. **Discovery, ranking and the heavy work run only there.** YouTube search and subtitles go through yt-dlp, articles
   through trafilatura. Taste ranking is `ranker.py`, `taste.py` and `variety.py`. Then there's Whisper, mokuro, the AI
   keys in `.env`, and the Immersion Tracker files.
3. **The Wi-Fi link goes one way.** The computer listens; the phone asks. `/sync/rpc` forwards what the phone can't do
   itself to the computer. Two phones only meet through files or a folder.

Code today: about 23,000 lines of Python behind the API, and 4,700 lines of TypeScript in the phone's engine
(`frontend/src/local`). The phone's engine is a port that is checked against the computer's answers (`lingo phone
export` writes the fixtures).

## Recommendation

* **Keep two engines, but make them share data, not code.** Python stays the computer's engine: it has the CLI and the
  `/lingo` modes for AI terminals, and the optional heavy tools. The phone's TypeScript engine becomes complete. Every
  device takes its language knowledge (dictionaries, lemma tables, word ranks, sources) from the same files, downloaded
  from the same public places, so both engines give the same words. The logic that has to exist twice gets fixture
  tests like the engine's today.
* **A language store on the phone's disk.** sql.js keeps the whole database in memory, so a dictionary can't live in
  it. Dictionaries and word tables get a second SQLite database on the device's disk.
* **The same Wi-Fi link on every device.** Each device listens while the app is open and finds the others on the
  network. Either side can start a sync, phone to phone included. Everyday requests no longer cross devices: each
  device answers its own screens.
* **Heavy work as optional capabilities.** A device that can transcribe or read manga text takes requests for it
  through the change log, from any device and by any route (Wi-Fi, file, folder). A device without it simply asks.
* **A native desktop app** around the Python engine. Android stays on Capacitor.

Considered and not recommended:

| Option | Why not |
|---|---|
| Python on Android (Chaquopy) | spaCy and fugashi need native libraries with no Android builds (thinc, MeCab); two runtimes in one APK; no gain for the phone's screens |
| One TypeScript engine replacing Python on the computer too | A rewrite of 23,000 lines, and the CLI and AI-terminal modes would move with it. Possible later, once the phone's engine is complete |
| One Rust core for both (Tauri 2) | Rewrites both engines. Tauri can't run a Python helper on Android, so the heavy tools would still need another home |

## Feature by feature

| What | Computer today | On the phone as a peer | Optional? |
|---|---|---|---|
| Storage | SQLite files | Your data: in memory as now (sql.js, saved after each change). Language data: SQLite's own WebAssembly build on the device's disk (OPFS, the `opfs-sahpool` VFS, which needs no special headers) in a worker | no |
| Dictionaries | Yomitan zips from public addresses (Wiktionary dictionaries on Hugging Face, Jitendex on GitHub), compacted by `dictionary/structured.py` | Download the same zip and compact it with a port of `structured.py`, checked against the Python output on the same zip. A phone edition drops what the app never shows, to fit in about 100 MB per language (to be measured) | no |
| Word splitting and lemmas | spaCy (de, es, fr, pt, ru, it, ro), fugashi with UniDic (ja), pkuseg (zh), the dictionary's "form of" entries (hi, ar, bn and others) | Latin, Cyrillic and Indic scripts: `Intl.Segmenter`, plus a form-to-lemma table built from the dictionary's "form of" entries and spaCy's lookup tables (MIT, JSON). Japanese, Chinese and Korean: Lindera in WebAssembly (UniDic, CC-CEDICT, ko-dic). The computer uses Lindera too (Python bindings), so both give the same words | no |
| Word ranks | wordfreq | The same lists, shipped in the app (built: `frontend/public/ranks`, CC BY-SA attribution there and in Help) | no |
| Articles | RSS from `config/sources.yaml`, trafilatura | RSS read natively (as podcasts are today), the source list shipped in the app, the article extractor in `documents.ts` | no |
| Videos | yt-dlp: search, channel lists, subtitles | NewPipeExtractor (Java) in a small Capacitor plugin: search, channels and subtitle tracks. It's GPL-3.0, which can be combined with this app's AGPL-3.0. Videos keep the same id on every device (it comes from the source), so both find the same rows | no |
| Podcast search | Apple's podcast search (`services/podcasts.py`) | The same search from the phone (built: `local/podcasts.ts`) | no |
| Ranking and taste | `ranker.py`, `taste.py`, `variety.py` | Ported, checked against the computer's answers. Suggestions are no longer the computer's last ranking | no |
| AI explanations, tutor | Key in the computer's `.env` | The phone's own key, kept in Android's keystore; keys stay per device | yes |
| Voices | edge-tts | Android's voices (already) | yes |
| Transcription | faster-whisper | whisper.cpp in a plugin (the base model is about 60–75 MB; slow on most phones), or a request to a device that has it | yes |
| Manga text | mokuro | ML Kit's on-device Japanese recognition (vertical text to be tested), or a request to a device that has mokuro. `.mokuro` files already import | yes |
| Immersion Tracker | A CSV folder on disk | Pick the CSV in the app | yes |
| CLI, `/lingo` modes | Computer | stays on the computer | — |

## The link between devices

Today the computer runs an encrypted listener and pairing uses a QR code. Both stay, and every device gets them:

* **Listening.** In the Android app, a Capacitor plugin runs a small HTTP server (for example NanoHTTPD) while the app
  is open. Android 15 and later limit background servers: a data-sync foreground service gets six hours, and it can't
  start at boot. So a phone syncs when it opens, on **Sync now**, and through the shared folder as today.
* **Finding each other.** mDNS: Android's `NsdManager` on the phone, zeroconf on the computer. Saved addresses and
  Tailscale keep working.
* **Pairing either way.** Either device shows the QR code and either scans it. Each keeps its peers' keys.
* **A sync** is the same pull and push as now (`/sync/log/pull`, `/sync/log/push`), started by whichever device wants
  it. Packs become ordinary files a device can ask any peer for.
* **`/sync/rpc` is retired for everyday requests** (built): once its first sync is in, a paired phone answers its own
  screens whether or not the computer is in reach (`frontend/src/local/phone.ts`), exactly as an unpaired one does. What
  it still asks a paired computer for are extras: AI explanations and the tutor, scoring your shadowing, books, PDFs and
  manga to add, a history CSV, reports. It stays only until
  work requests (below) cover "do this on the computer now".

## Heavy work as capabilities

* Each device says what it can do (`transcribe`, `manga-ocr`, `download-video`), in a synced table of devices.
* A request is a synced row, `work_requests`: what to do, the item's global id, who asked, who took it, and its state.
  A device that can do it takes it; when two take it apart, the earlier claim by clock wins. The result travels like
  any change.
* Bigger results (transcripts, books, manga pages) need a way to travel between devices. They'd go in a file store
  named by content hash (`blobs/<sha256>`), fetched from a peer when needed or copied through the shared folder. This
  also closes the "Text bodies" gap in SYNC.md.

## The desktop app

Today `npm run start` serves the app on 127.0.0.1:8787 in a browser tab. A native app would be a **Tauri 2 shell**:

* a window, a tray icon and start at login;
* it starts the Python engine as a sidecar, a standalone Python build (python-build-standalone, as uv uses) so nothing
  needs installing;
* models and dictionaries still download on first use;
* the CLI and the `/lingo` modes keep working on the same data folder.

Electron would also work but is much larger. Android stays on Capacitor: Tauri 2 can't run a Python sidecar on
Android and would bring nothing the APK lacks.

## Phases

Each phase ships on its own, with tests in the same style as SYNC.md's. A phone that works alone comes first, the
link between devices last: syncing is optional.

| Phase | What | Size | Status |
|---|---|---|---|
| A | A language store on the phone: a second SQLite database on the device's disk (OPFS), run in a worker, for dictionaries and word tables | M | done |
| B | Language data on the phone: dictionaries downloaded and compacted there, lookups from them, word forms and word ranks without a computer | L | done |
| C | Discovery on the phone: RSS articles, podcast search, videos and subtitles, web search | L | done |
| D | Ranking on the phone: port of the ranker, taste and variety, checked against the computer | M | done |
| G | The desktop app: a Tauri shell around the bundled Python engine (can run alongside any other phase) | M | |
| F | Optional heavy work: capabilities, work requests, the content file store | L | built, not tried on a phone yet |
| E | The same link on every device: listener and discovery on Android, pairing both ways, phone-to-phone sync, rpc retired for reading | M | |

A before B (dictionaries need real storage). B before C and D (both need words and lemmas). The same item found on
two devices now merges into one (below, under **Risks**), which C and E needed.

**Why your own data stays where it is (for now).** The phone's engine reads and writes your data synchronously, in
about 30 places, and the sync, folder and network code relies on that. Moving it into a worker would rewrite all of
it. Your data is small: tens of MB, not hundreds. It stays in memory, saved a moment after each change and at once when
the app goes to the background. The dictionaries are the part that can't live in memory, so they get the new store.
Lookups were already asynchronous, so the engine doesn't change shape.

## Left out of the phone on purpose

These stay on the computer. A phone shows what they made (once synced) but doesn't do them itself:

| What | Why |
|---|---|
| Whisper transcription | Too slow on most phones for a video's length; videos with subtitles don't need it. A phone can ask a paired computer for it. May come later as an optional download (whisper.cpp) |
| Manga text recognition (mokuro) | A large Python model; vertical Japanese is unreliable with what phones offer. Manga that already has a `.mokuro` file reads on the phone; for other volumes it can ask a paired computer |
| Downloading videos and local media files | yt-dlp and ffmpeg; the phone plays YouTube in its player |
| Natural neural voices (edge-tts) | The phone uses its own voices |
| The `lingo` CLI and the `/lingo` modes for AI terminals | They run on the computer by design |
| The Immersion Tracker's folder | The phone takes the CSV through the file picker instead |

Anything else that turns out not to be possible on a phone is added here when it's found.

## Risks and open questions

* **The same item found on two devices became two. Fixed (December 2026).** A collection got a random global id on
  the device that first saved it, so a podcast followed on the phone *and* on the computer became two shows, their
  episodes split between them, and a short guid such as "1" could even pair the wrong episodes across devices. Now:
  * every collection but your own lists is named by its natural key (feed address, playlist address, channel or
    series title), the same on every device, so the two are one row;
  * rows older versions made move to that id on each device (`changelog.canonicalize`, in both change logs), their old
    ids kept as aliases so entries still naming them land on the one row; the rows' episodes and progress fold together;
  * episodes are named by feed and guid (`podcasts.episode_id`, the same on the phone);
  * what a merge can't apply is shown on the sync screens and in `lingo changes status` instead of being skipped
    silently.
  Videos and articles were already named by their source's id. Tests: `test_sync_merge.py` (the same show followed on
  two devices, in either order; shows numbering episodes alike) and `test_phone_copy.py` (the phone merges as the
  computer does). See docs/SYNC.md, "The same thing found on two devices apart", for the limits.
* **Size on the phone.** Measured: German is about 170 MB on the phone (602,286 entries) and Spanish has 1.5 million
  entries. A phone edition that drops what the app never shows is still to be tried. Storage and first-download time
  decide how many languages a phone can hold.
* **YouTube.** Unofficial access breaks from time to time and recently needs proof-of-origin tokens. It affects yt-dlp
  and NewPipeExtractor alike, so both need updating when it changes. An official YouTube Data API key could cover
  search, but not subtitles.
* **Same words on both devices.** Different splitters give different lemmas, and with them different known-word counts.
  Sharing the data (lemma tables, Lindera on both) keeps them aligned. A fixture test per language checks it.
* **Licences.**
  * NewPipeExtractor is GPL-3.0, compatible with the app's AGPL-3.0.
  * Wiktionary data, Jitendex and wordfreq's data are CC BY-SA: credit them in the app.
  * spaCy's lookup tables are MIT.
* **Battery and speed.** Analysing a long book or a video's subtitles on a phone takes time. Do it in a worker, a
  little at a time.
* **Two engines to keep in step.** Every new feature that touches words or ranking is written twice. The fixtures
  catch drift, but it's ongoing work.

## Sources

* [SQLite WebAssembly: persistence and the opfs-sahpool VFS](https://sqlite.org/wasm/doc/tip/persistence.md)
* [Capawesome: SQLite in Capacitor apps](https://capawesome.io/docs/sdks/capacitor/sqlite/), and
  [benchmarks of native SQLite against OPFS on Android](https://github.com/powersync-ja/powersync-js/pull/708)
* [Lindera WebAssembly](https://lindera.github.io/lindera/lindera-wasm.html) and its
  [Python bindings with UniDic](https://pypi.org/project/lindera-python-unidic/)
* [spacy-lookups-data (MIT)](https://pypi.org/project/spacy-lookups-data)
* [NewPipe Extractor](https://github.com/teamnewpipe/newpipeextractor) and its
  [stream and subtitle information](https://www.mintlify.com/TeamNewPipe/NewPipeExtractor/api/info/stream-info)
* [ML Kit text recognition v2, Japanese on device](https://developers.google.com/ml-kit/vision/text-recognition/v2/android?hl=ja)
* [Whisper on Android: model sizes in practice](https://gist.github.com/danielrosehill/8de84be9e906b5a2d3b94e554e8961af)
* [Android foreground service changes](https://developer.android.com/develop/background-work/services/fgs/changes)
  and [timeouts](https://developer.android.com/develop/background-work/services/fg-service-timeout)
* [Chaquopy](https://chaquo.com), and a [failed spaCy build for Android](https://www.github.com/F1uctus/p4a-recipes/issues/1)
* [Tauri 2.0](https://v2.tauri.app/blog/tauri-20/) and [sidecars on Android](https://github.com/tauri-apps/tauri/issues/9774)
* [wordfreq licences](https://cdn.jsdelivr.net/npm/nodewordfreq@0.2.1/NOTICE.md)
* [YouTube transcripts and proof-of-origin tokens in 2026](https://dev.to/jamhimself/why-your-youtube-transcript-scraper-started-returning-empty-strings-and-how-to-fix-it-in-2026-20ed)
