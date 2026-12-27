# Keeping devices in sync: the change log

**Goal:** the computer and the phone each work fully on their own, with no server and neither depending on the other.
Whenever they can reach each other (home Wi-Fi with no internet, Tailscale, a shared folder, a file), they swap what
changed and end up the same. Each one also backs itself up to a folder you choose.

The plan has seven phases. Every device records each change to your data in a change log (phase 1); devices swap
the entries the other lacks and merge them so they end up equal, whatever order they meet in (phase 2). All seven are
done: the phone also keeps its own copy and works it out itself (3–5), the entries can travel over the Wi-Fi, in a
file or through a shared folder (6), and every device backs itself up on a schedule and restores exactly (7).

| Phase | What | Status |
|---|---|---|
| 1 | Every change to your data is recorded, with ids that mean the same thing on every device | **done** |
| 2 | Two-way sync: devices swap the entries the other is missing; merge rules for changes made on both sides | **done** |
| 3 | The phone keeps its own full copy (same schema files) and answers the app's requests itself | **done** |
| 4 | The light engine on the phone: vocabulary model, level range, difficulty, recommendations | **done** |
| 5 | The phone adds content itself: splitting words, simple discovery (RSS, podcasts, pasted links) | **done** |
| 6 | More ways to swap entries: a shared folder (Syncthing, a cloud folder), a sync file sent any way you like | **done** |
| 7 | Automatic backups on every device, to a folder you choose, and an exact restore | **done** |

Heavy work (Whisper, manga OCR, video downloads, deep discovery, AI) stays on the computer. Its results reach the
phone as entries and files like everything else. **Next:** every device a full peer, with the heavy work optional on
each: see [PEERS.md](PEERS.md) (a proposal).

## How the log works

* **The database records changes itself.** Triggers on every synced table write one entry per inserted, updated or
  deleted row, in the same transaction as the change. No code path can forget to. They're generated from the
  specification in [`backend/app/sync/changelog.py`](../backend/app/sync/changelog.py) and installed by migration
  `0009_change_log.sql`.
* **Global names.** Row numbers differ between devices, so an entry names a row by a key that's the same everywhere:
  * a natural key where the table has one: a language's code, a word's `[language, lemma, reading]`, a setting's key;
  * otherwise a random id kept with the row: `gid` (added by 0009), or the `client_uuid` these tables already had.

  References inside an entry use those names too: a word event says `"content_item": "<gid>"`, not `content_item_id: 57`.
* **Clock.** Each entry carries a hybrid logical clock stamp, `<ms>-<counter>-<device>`, kept in `sync_clock` and
  advanced by the triggers. Its text sorts in the order the changes happened and is unique, so it is also the
  entry's id. Replaying an entry that is already there does nothing.
* **Entries.** `insert` carries the whole row, `update` only the columns that changed, `delete` only the key. If
  an update changes a row's key (a renamed setting), it is recorded as a `delete` plus an `insert`.
* **Existing data.** The first launch after the update records every row that's already there as an `insert`
  (the "baseline"), once.

### What syncs, and what doesn't

Everything in `ENTITIES` syncs: languages, settings, word statuses and their history, the sentences words were saved
from, logged time, goals, interests, grammar progress, shadowing, the tutor, playlists and the library
list (titles, status, progress, likes).

`NOT_SYNCED` in the same file lists every other table and why. In short:
* word dictionary data (recreated from the word's key);
* content bodies (transcripts, books, manga pages), which travel as files; the paragraphs of a text or article you
  added yourself do sync (`content_chunks`, phase 5);
* scores each device recomputes;
* imports, jobs, the AI cache and usage, which belong to the machine that did them.

Settings describing the machine (`DEVICE_SETTINGS`: Whisper and voice choices, AI provider, discovery
bookkeeping) stay on the device too.

A new table must be added to one list or the other, or `test_changelog.py` fails.

## Checking it

```powershell
uv run --project backend lingo changes status
```

```powershell
uv run --project backend lingo changes verify
```

`verify` replays the whole log into a temporary empty database and compares it with your data. It changes nothing.
Run with `LINGO_CHECK_CHANGELOG=1`, the test suite does the same check after every test that touches a data folder.

## Changing the schema

A migration that adds a column to a synced table must also recreate that table's triggers: drop the four
`cl_<table>_*` triggers and create them again from `changelog.all_triggers_sql()`.
`test_migrated_triggers_match_the_specification` fails until it does. Columns that shouldn't sync go in the entity's
`local` list.

## Swapping and merging (phase 2)

**What a device has** is, for every device that made changes, the stamp of the latest of its changes this log holds
(`changelog.versions()`). A device's changes always travel in the order it made them, so that's exact. To sync, a
device sends what it has; the other answers with every entry it lacks, oldest first, a page at a time
(`changelog.missing()`), and the other way round. Entries made on one device reach a third through any device in
between.

**Merging.** Each received entry is kept in the log as it came, and its row becomes what *folding* all that row's
entries in clock order gives (`changelog._merge`). The same entries give the same row on every device, so devices
that met in any order end up equal:

* **The later change wins, field by field.** Entries carry only the fields that changed, so a status changed on the
  phone and a note written on the laptop both stay.
* **Two devices created the same row apart** (a word both looked up, the same video both found): the first one's
  values stay, since the second only made it with what it had then. Changes made to it afterwards still apply.
  A video or article's id comes from where it's from (`'x' + hex(source|external_id)`), so it is one row.
* **Counters add up** (a word's lookups and exposures, how often a suggestion was shown, practice counts): an update
  carries how much it added (`"+lookups": 1`).
* **Reading progress never goes backwards.** An update carries the value it replaced (`"^progress": 0.3`). If that's
  not the value there now, the change was made without seeing it, and the larger one stays (with its position).
  If it is, it's a deliberate change, such as starting a book again.
* **A deletion** removes the row; changes made apart before it don't bring it back. Deleting what a row belongs to
  (a video and how often it was shown) deletes the row on every device.
* **Clock.** Receiving entries moves this device's clock past them, so a change made next is later than everything
  it has seen, even when its own clock is behind.

The phone swaps entries through the encrypted Wi-Fi listener: `POST /sync/log/pull` (send what you have, get what
you lack) and `POST /sync/log/push` (send the laptop's lacks; it answers with what it has now). Tests:
`backend/tests/test_sync_merge.py` (three devices making random changes and syncing in random order end up equal).

### The same thing found on two devices apart

A row's global id must be the same wherever it's made, or two devices that found the same thing apart keep two rows
of it. Words, languages and settings are named by what they are; videos and articles by their source's own id. A
**collection** (a podcast show, a saved playlist, a YouTube channel, a manga series) is named by its natural key
since migration 0010 (`Entity.natural`: `'c' + hex(language|kind|feed address or title)`; your own lists keep a
random id). So the same show followed on the phone and on the laptop is one show, with one set of episodes and one
listening position each.

* **Rows an older version made** under a random id move to their natural id (`changelog.canonicalize()`, at each
  launch and after each sync, recorded like any change): the row joins the one already there, or is copied to its
  natural id; what points at it (the show's episodes) follows; whether you follow it stays on if it was on in either
  (`Entity.keep_max`). Its old id is kept in `sync_aliases` (this device only), so entries that still name it, from a
  device not updated yet, land on the one row. A device receiving the deletion of a row another device moved first
  moves what points at it here too (`_moved_away`), so nothing it alone had is lost.
* **Episodes** are named by their feed and guid (`podcasts.episode_id`, the same on the phone): a guid made to be
  unique (an address, a long id) as it is; a short one ("1", "ep-2", which many shows use) after the feed's address.
  Before, a short guid the second show also used was stored under that device's own number for the show, which could
  pair the wrong episodes across devices. Episodes stored under the older names are recognised and not stored twice.
* **Limits.** A device on an older version keeps writing under the old ids until it's updated; its new episodes still
  land on the one show through the aliases. Episodes of a show numbering them "1", "2"… that two devices stored apart
  before this version may be listed twice; unfollowing and following the show again tidies them up.

### When a change can't be merged

An entry that can't be applied here (a newer app's table, a row it needs that this device doesn't have) is kept in the
log all the same, for other devices, and noted on this device: `GET /api/sync/problems` (the phone answers it from
its own copy), shown on the sync screens (Settings → Phone on the computer, the sync screen on the phone) until you
clear it (`DELETE /api/sync/problems`), and in `lingo changes status` (`merge_errors`). Updating the app on every
device usually brings them in.

**Compaction.** At each launch, a row whose last entry deletes it keeps only that entry (`changelog.compact()`).
That is always safe: a device that still lacks the forgotten entries gets the deletion, which is later than all of
them. Suggestions the discovery added and dropped are most of the log otherwise.

## The phone's own copy (phase 3)

The app on the phone keeps your data in its own SQLite database: [sql.js](https://sql.js.org/) (SQLite compiled to
WebAssembly) in the app's WebView, saved in IndexedDB a moment after each change. It is built from the computer's own
migration files (`backend/app/db/migrations/main`, carried in the app), so its tables and its change-log triggers are
the computer's. sql.js has no full-text search; the search index table is created as a plain table there and left
empty.

* **Merging** is `frontend/src/local/changelog.ts`, a line-by-line port of the receive side of
  `app/sync/changelog.py`. The rules it needs (which tables sync, keys, references, counters, maxes) and the language
  catalogue are generated from the Python side: `lingo phone export` writes `frontend/src/generated/`, and a test fails
  when they're out of date.
* **Answering.** `frontend/src/local/api.ts` answers the app's everyday requests from the copy, in the same shape as the
  computer's API: settings, languages, today's time, recent activity, the shelves and an item, reading progress,
  later/dismiss/like/watched, word statuses, saved words and lookups (dictionary entries from the texts saved
  offline). Search and discovery go to the computer while it's in reach, and are the
  phone's own when it isn't ([PEERS.md](PEERS.md)). Anything else (AI, the tutor, Whisper) needs the computer.
* **When it answers.** A paired phone asks the computer while it's in reach until its first full sync has finished;
  from then on it answers from its copy. Out of reach, it answers from its copy as far as it got, even when a first
  sync was cut off half-way (pages are kept as they arrive), so it never stops at "can't reach". Pairing with a
  *different* computer starts the copy clean.
* **When it syncs.** Once each time the computer comes into reach (the app opening at home, the Wi-Fi coming back),
  and whenever you tap **Sync now** (Settings → Sync with your computer, or the sync screen). Not on a timer and not
  after each change: changes made on the phone reach the computer at the next of those.
* **Progress.** A sync shows a round progress ring (top bar, Settings, the sync screen) with how far it is and about
  how long is left, then a tick: *you can disconnect*. The first pull page says how many entries there are in all
  (`"count": true` → `"remaining"`). The phone sends its progress with each request and `POST /sync/log/done` at the
  end; the computer keeps it in memory (`app/sync/activity.py`) and shows the same ring (`GET /api/sync/activity`,
  top bar and Settings → Phone). While syncing, the phone checks every 4 s that the computer still answers; after two
  misses it stops the sync at once (keeping what arrived) and carries on alone.
* **Pairings.** The first pull page also says which copy of your data the phone holds (`"copy"`: its change-log device
  id). The computer keeps it with the pairing and retires older pairings of the same copy, so a phone that
  disconnected out of reach and paired again is listed once. Disconnecting on the phone ends the pairing on the
  computer when it's in reach (`POST /sync/unpair`), and a new code scanned while paired replaces the pairing before
  (`"replaces"`). The pairing code names the computer's own copy too, so pairing the same computer again keeps the
  phone's copy, with whatever it hadn't synced yet; only a different computer starts it clean.
* **Row numbers.** An insert entry carries the row number it got (`"#id"`). A device receiving it uses the same number
  when it's free there, so a video is usually item 12 on both. When it isn't, the app asks the computer about an item
  by its global id (`content_gid`), and the computer translates it.
* **The phone alone.** The first screen of the Android app offers **Use on this phone alone**: the copy then starts
  empty, the phone offers the language catalogue itself and adds languages (word splitters and dictionaries come with
  a computer later), and everything works that needs no computer. Pairing a computer later merges the two: nothing on
  either is lost, and languages added on the phone get their tools installed on the computer.

Tests: `frontend/tests/local.test.ts` (`npm test` in `frontend/`, under Node) and `backend/tests/test_phone_copy.py`,
which runs a phone copy under Node, gives it the computer's whole log, checks that it holds exactly the computer's
data and answers the app's requests as the computer's API does, then sends the phone's own changes back.

## The light engine on the phone (phase 4)

The phone works out your level and how hard a text is itself, with a TypeScript port of the computer's engine
(`frontend/src/local/engine.ts`): the vocabulary model, the starting estimate from hours and the level
you chose or the exam you passed, the profile, and the difficulty window and item scores. The engine's settings
(the hours roadmap and vocabulary bands from `config/baselines.yaml`, the exams) come from the computer through `lingo phone export`, which also writes
`frontend/tests/fixtures/engine-cases.json`: the computer's own answers for a set of cases, which the phone's port must
give too (`npm test` in `frontend/`). Level estimates stay ranges with a confidence value.

Two things the phone can't make itself come from the computer as **packs**, fetched after each sync
(`POST /sync/phone/packs`, `app/sync/phone_packs.py`), or carried by the computer's sync files and its
`packs.lingosync` in a shared folder when the two never meet (phase 6), and kept in a table of their own on the phone (not synced), each
with a version so an unchanged one isn't sent again:

| Pack | What | Used for |
|---|---|---|
| `ranks` | the frequency list (50,000 words) | a word's rank and how likely you know it, in lookups and levels (the app carries its own copy until this arrives) |
| `suggestions` | every item's level score, and what its words say about it (new words it teaches, fading ones it brings back, closeness to what you enjoyed, its subject); also the first 300 suggestions of each shelf, for older versions of the phone app | the library shows each item's level; the phone ranks with them |

**Which answers where.** Your overview, your level and your starting point always come from the phone. Setting your starting point and the suggestions go to the computer when it's in
reach (it weighs what you watched there and ranks with your taste) and come from the phone when it isn't, or when the
phone is used alone: the phone ranks by itself with the same rules (`frontend/src/local/ranking.ts`), from your whole history.

Tests: `frontend/tests/engine.test.ts`, and `backend/tests/test_phone_copy.py`, which checks the phone's overview,
level, starting point, library and suggestions against the computer's API on the same data.

## The phone adds content itself (phase 5)

Away from the computer, or with no computer at all, the phone adds and reads texts on its own
(`frontend/src/local/content-routes.ts`):

* **Pasted text** and **an article from a link** become library items with their paragraphs. The phone fetches the
  page itself (natively in the Android app, so any site can be read) and keeps the article's paragraphs, title,
  picture and site (`documents.ts`; the computer uses a full article extractor, the phone takes the article's
  paragraphs).
* **Podcasts:** following a show by its feed address and checking for new episodes (at most every 12 hours unless
  asked) read the RSS feed on the phone. The list of shows and their episodes always comes from the phone's copy.
* **Words.** The phone splits text into words and sentences with the system's own word splitter (`Intl.Segmenter`,
  which knows Japanese and Chinese words too: `words.ts`). It has no lemmatiser: a word's lemma is its form as
  written, lower-cased, except a German noun's capital. That is enough to colour the words you know and to look them
  up, and to score the text for your level (`analyzer_version = 'phone-1'`, kept on the phone).
* **Reading.** A text with its paragraphs on the phone is shown page by page with every word coloured and clickable,
  as on the computer. While the computer is in reach it shows the texts it analysed itself (with real lemmas and,
  in Japanese, readings); the phone shows the ones it analysed, and every text when the computer is out of reach.

**Texts travel.** The paragraphs of texts and articles you added (`origin = 'user_added'`, type `text` or `article`)
sync like the rest (`content_chunks`), so a text pasted on either device can be read on both. When one arrives, the
computer queues its own analysis (`app/sync/arrivals.py`, run after entries arrive in any way), and its result
(word count, analysis done) comes back to the phone at the next sync.

Tests: `frontend/tests/content.test.ts`, and in `backend/tests/test_sync_merge.py`, a text added on one device that
arrives with its paragraphs and is analysed there.

## Sync files and a shared folder (phase 6)

When the devices can't reach each other, the entries travel another way. Merging is the same whichever way they
come, and an entry that's already there is skipped, so any mix of ways works and nothing is applied twice.

**A sync file** (`.lingosync`; backups are `.lingo`) holds change-log entries: gzip-compressed JSON, or, with a passphrase, that sealed with
AES-256-GCM under a key PBKDF2-SHA256 (210,000 rounds) makes from the passphrase. The format is in
[`backend/app/sync/bundle.py`](../backend/app/sync/bundle.py); the phone writes and reads the same files
(`frontend/src/local/bundle.ts`). Each file also says what its writer's log holds, so the device that reads it can
write a reply with only what the writer lacks. A computer's file also carries the phone's packs for every language
you learn (`"packs"`, about 0.3 MB a language), so a phone that only ever syncs through files has its word ranks
and suggestions too; the phone keeps those whose version is new to it, and a computer ignores them.

```
lingo changes export D:/to-phone.lingosync [--passphrase ...]   # everything (or --to <device>: what it lacks)
lingo changes import D:/from-phone.lingosync [--passphrase ...]
```

In the app: Settings → Phone → **Sync without a connection** on the computer, and the phone's sync screen
(`/connect`, also for a phone used alone). On Android, **Save a sync file** opens the share sheet (Quick Share,
email, a chat, Drive), through the app's small `SyncFile` plugin; **Open a sync file** picks one.

**A shared folder** is any folder every device sees a copy of: Syncthing, Dropbox, OneDrive, Google Drive, a network
drive. Inside it, `lingo-sync/<device>/` holds the sync files that device wrote, and a device only ever writes into
its own folder, so a folder service never has two versions of one file to reconcile. A sync
([`folder.py`](../backend/app/sync/folder.py)) reads the files it hasn't read yet, all of them in clock order (a row
always comes before what points at it), then writes one file with what the folder lacks. A file that's still being
copied in is read next time. With a passphrase, every file is encrypted, so the cloud never sees your data. A
computer also keeps `lingo-sync/<device>/packs.lingosync` there: a sync file with no entries and the phone's packs,
rewritten only when they change. Readers skip it when they look for changes; a phone reads it again when it changes.

**The phone** syncs with a shared folder too (`frontend/src/local/folder-sync.ts`, the same layout and steps as
`folder.py`): in the Android app, the sync screen → **Sync without a connection** → **Shared folder** → **Choose a
folder…**, then pick the folder Syncthing, Google Drive or Dropbox keeps on the phone (the same one the computer
uses). Android's own picker is needed because the app can't see files other apps put in its Documents folder. The
app syncs with it 3 seconds after it opens, every 5 minutes, and whenever you leave it or come back, so what you
just did reaches the folder; pages refresh when changes arrive. The folder's address and passphrase stay on the phone.

```
lingo changes folder D:/Dropbox --save [--passphrase ...]   # sync now and remember it
lingo changes folder                                        # sync with the saved folder
lingo changes folder --forget
```

The running app syncs with the saved folder at start and every 5 minutes. What a device read from the folder, the
folder's path and its passphrase stay on that device (`sync.*` settings, never synced).

Tests: `backend/tests/test_sync_files.py` (three devices that never meet end up the same through a folder; a file
still arriving; the phone and the computer read each other's protected files, the phone under Node),
`backend/tests/test_phone_without_wifi.py` (a phone and the computer through a folder both ways, encrypted, packs
included; the same thing changed on both; two phones with the computer off; a wrong passphrase; a half-copied file)
and `frontend/tests/bundle.test.ts`.

## Backups (phase 7)

Every device backs itself up on its own, with no server: by default **every day**, into a folder you choose, keeping
the newest **10** of its own. Change any of it in Settings → **Backups**, on each device (the settings are that
device's own, `backup.*`, never synced). A backup is a `.lingo` file, a zip with `manifest.json` (what's in it, which
device made it: `kind` is `computer` or `phone`), the database `lingo.db`, and:

* on the computer ([`backup.py`](../backend/app/services/backup.py)): your library (books, manga, your media),
  recordings, reports, imported CSVs and `device.json` (so paired phones keep working). Dictionaries and language
  models download again after a restore; API keys (`.env`) are never in a backup. The default folder is
  `data/backups`; any full path works (a USB drive, a NAS, a folder Syncthing or OneDrive copies elsewhere). The
  running app checks every 10 minutes whether one is due.
* on the phone ([`frontend/src/local/backup.ts`](../frontend/src/local/backup.ts)): `files/phone.json`, what the app
  keeps beside the database (pairing, the outbox, reader preferences). The default folder is the phone's
  **Documents/Lingo OS**, which stays when the app is uninstalled (on Android 9 and older, the app's own folder);
  **Choose a folder…** takes any other (an SD card, Syncthing's or Drive's folder), through the app's `Folder` plugin.
  The phone backs up while the app is open, whenever one is due. Texts and episodes saved for offline aren't in it:
  save them again.

Files are named `lingo-os-<date>-<time>-<kind>-<device>.lingo`, so they sort by date and several devices can share one
folder: each one only ever deletes its own older backups. While it's being written a computer's backup ends in `.part`;
one that was interrupted is deleted once it has been left alone for an hour.

**Restoring** (Settings → Backups → **Restore**, or **Restore from a backup file…**; on a new phone, from the first
screen) first saves what's there now as a `before-restore` backup, then puts the backup back: the device is exactly as
it was when the backup was made (every table, every file). A computer's backup restores only on a computer and a
phone's only on a phone. The device then records its changes under a **new name** in the change log. That matters
for syncing: another device that kept changes made after the backup sees a name whose changes it has but the restored
device lacks, and sends them back at the next sync, so every device still ends up the same and nothing done elsewhere
is lost. To take every device back to one moment, restore a backup on each.

```
lingo data backups [--json]                                   # the schedule and the backups (read-only)
lingo data schedule --every 24 --keep 10 --folder E:/Backups [--now]
lingo data export | import <file>                             # one backup by hand / restore one
```

Tests: `backend/tests/test_backup_schedule.py` (the schedule, tidying up per device, a failed backup, an exact
restore, devices converging after a restore), `backend/tests/test_phone_backup.py` (the phone under Node: its file
read by Python, each kind refused on the other, an exact restore, then syncing to the same data) and
`frontend/tests/backup.test.ts`.

## Known gaps

* **Phone outbox.** Changes an older phone app sends through the outbox (and a new one sends while its copy is
  still filling) are recorded on the computer as the computer's changes. Phones with their copy ready send log
  entries instead, under their own name.
* **How well you remember a word** is worked out more simply on the phone (from how often and how lately you met it), so
  how much a text it analysed itself brings back your words can differ a little from the computer's answer.
* **Files between devices.** Books, manga volumes and transcripts travel as files named by their SHA-256, listed in
  `content_files`, over Wi-Fi (`/sync/blobs/want|get|put`) or the shared folder (`<device>/files/`, sealed when there's a
  passphrase; up to 300 MB a file there). A computer takes every book it lacks; a phone fetches one when you tap **Keep on
  this phone**. An article's text isn't sent: each device reads it from its site. An app that isn't updated yet lists
  changes to the new tables as "couldn't be merged"; they're applied once it is.
* **A request a computer never finished** (it was switched off for good) stays "being done" until you cancel it and ask again.
* **Words on the phone** come from a table of forms the app carries (docs/PEERS.md), not a language model: most are the
  computer's, but a form with several readings ("meine") gets its usual one whatever the sentence, and a rare form not in
  the table stays as written. There's no furigana on the phone's own Japanese texts.
* **Sync folder size.** A shared folder only grows: every device's files stay there. Delete `lingo-sync` and sync
  each device again to start it afresh (each device then writes its whole log once).
* **Imported sessions** are named `import:<entry_id>`, so a CSV imported on two devices counts once.
