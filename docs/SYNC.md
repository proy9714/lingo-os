# Keeping devices in sync: the change log

**Goal:** the laptop and the phone each work fully on their own, with no server and neither depending on the other.
Whenever they can reach each other (home Wi-Fi with no internet, a shared folder, later a server), they swap what
changed and end up the same.

The plan has seven phases. **Phase 1 is done:** every computer records each change to your data in a change log, and
replaying that log rebuilds exactly the same data. The other phases build on it.

| Phase | What | Status |
|---|---|---|
| 1 | Every change to your data is recorded, with ids that mean the same thing on every device | **done** |
| 2 | Two-way sync: devices swap the entries the other is missing; merge rules for changes made on both sides | next |
| 3 | The phone keeps its own full copy (same schema files) and answers the app's requests itself | |
| 4 | The light engine on the phone: vocabulary model, level range, difficulty, recommendations, Level Lab | |
| 5 | The phone adds content itself: splitting words, simple discovery (RSS, podcasts, pasted links) | |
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

## Known gaps, for Phase 2

* **Merging.** Replaying is correct for one device's history. When two devices change the same thing while apart,
  Phase 2 adds rules for merging the two:
  * the later change wins, field by field;
  * counters (lookups, exposures) add up instead of one replacing the other;
  * progress never goes backwards.
* **Log size.** Every suggested video or article the discovery adds or drops is an entry. On the real data the log
  adds about 10 MB. Phase 2 compacts entries that no other device still needs.
* **Phone outbox.** Changes the phone sends through the current outbox are recorded on the computer as the
  computer's changes. Phase 2 replaces the outbox with the log, so they keep the phone's own stamp.
* **Corrected manga text** (`manga_text_blocks.user_corrected`) lives in the manga content body and isn't in the log yet.
