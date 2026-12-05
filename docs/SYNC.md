# Keeping devices in sync: the change log

**Goal:** the laptop and the phone each work fully on their own, with no server and neither depending on the other.
Whenever they can reach each other (home Wi-Fi with no internet, a shared folder, later a server), they swap what
changed and end up the same.

The plan has seven phases. Every device records each change to your data in a change log (phase 1); devices swap
the entries the other lacks and merge them so they end up equal, whatever order they meet in (phase 2).

| Phase | What | Status |
|---|---|---|
| 1 | Every change to your data is recorded, with ids that mean the same thing on every device | **done** |
| 2 | Two-way sync: devices swap the entries the other is missing; merge rules for changes made on both sides | **done** |
| 3 | The phone keeps its own full copy (same schema files) and answers the app's requests itself | **done** |
| 4 | The light engine on the phone: vocabulary model, level range, difficulty, recommendations, Level Lab | **done** |
| 5 | The phone adds content itself: splitting words, simple discovery (RSS, podcasts, pasted links) | next |
| 6 | More ways to swap entries: a shared folder (Syncthing, a cloud folder), a sync file sent any way you like | |
| 7 | Optional accounts: a server that only stores the encrypted entries | |

Heavy work (Whisper, manga OCR, video downloads, deep discovery, AI) stays on the computer. Its results reach the
phone as entries and files like everything else.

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
from, logged time, goals, interests, Level Lab, grammar progress, shadowing, the tutor, playlists and the library
list (titles, status, progress, likes).

`NOT_SYNCED` in the same file lists every other table and why. In short:
* word dictionary data (recreated from the word's key);
* content bodies (texts, transcripts, manga pages), which will travel as files;
* scores each device recomputes;
* imports, jobs, the AI cache and usage, which belong to the machine that did them.

Settings describing the machine (`DEVICE_SETTINGS`: hosting, Whisper and voice choices, AI provider, discovery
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
  offline). Anything else (search, discovery, AI, the tutor, Whisper) still goes to the computer.
* **When it answers.** A paired phone asks the computer for everything until its first full sync has finished; from
  then on it answers from its copy and syncs in the background (a few seconds after a change, every two minutes, when
  the computer comes back in reach, and on **Sync now**). Pairing with a *different* computer starts the copy clean.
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
(`frontend/src/local/engine.ts`, `leveltest.ts`): the vocabulary model, the starting estimate from hours and the level
you chose or the exam you passed, the profile, the difficulty window and item scores, and the Level Lab's adaptive
test. Its settings (the hours roadmap and vocabulary bands from `config/baselines.yaml`, the exams, the test's
constants) come from the computer through `lingo phone export`, which also writes
`frontend/tests/fixtures/engine-cases.json`: the computer's own answers for a set of cases, which the phone's port must
give too (`npm test` in `frontend/`). Level estimates stay ranges with a confidence value.

Three things the phone can't make itself come from the computer as **packs**, fetched after each sync
(`POST /sync/phone/packs`, `app/sync/phone_packs.py`) and kept in a table of their own on the phone (not synced), each
with a version so an unchanged one isn't sent again:

| Pack | What | Used for |
|---|---|---|
| `ranks` | the frequency list (50,000 words) | a word's rank and how likely you know it, in lookups |
| `level` | about 240 test words with their right meaning and three wrong ones, and made-up words, built from the computer's dictionary (kept in `data/cache/level-pack-*.json`) | the Level Lab on the phone |
| `suggestions` | every item's level score, the first 300 suggestions of each shelf and Up next, as the computer ranked and presented them | the library shows each item's level; suggestions when the computer is out of reach |

**Which answers where.** Your overview, the Level Lab overview and your starting point always come from the phone.
The Level Lab test runs on the phone once it has the language's word pool (otherwise on the computer); a test started
on one device is finished there. Setting your starting point and the suggestions go to the computer when it's in
reach (it weighs what you watched there and ranks with your taste) and come from the phone when it isn't, or when the
phone is used alone: then the suggestions are the computer's last ranking, without what you've since watched,
finished, dismissed or disliked, and with the texts the phone scored itself placed by score.

Tests: `frontend/tests/engine.test.ts`, and `backend/tests/test_phone_copy.py`, which checks the phone's overview,
level, starting point, library and suggestions against the computer's API on the same data.

## Known gaps

* **Phone outbox.** Changes an older phone app sends through the outbox (and a new one sends while its copy is
  still filling) are recorded on the computer as the computer's changes. Phones with their copy ready send log
  entries instead, under their own name.
* **Suggestions offline** are the computer's last ranking: your taste and the variety rules are applied on the
  computer only.
* **Text bodies.** The copy holds every item's details, not the text of books and articles: reading one needs the
  computer, or a copy saved offline. Phase 5 syncs the texts you add yourself.
* **Corrected manga text** (`manga_text_blocks.user_corrected`) lives in the manga content body and isn't in the log yet.
