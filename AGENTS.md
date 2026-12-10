# Lingo OS: instructions for AI terminals

This folder is **Lingo OS**, a local-first language-immersion app. A learner adds languages from a catalogue
(`backend/app/languages/registry.py`): `zh`, `hi`, `es`, `ar`, `fr`, `bn`, `pt`, `ru`, `de`, `ja`, `ko`, `it`, `ro`. Commands that take a
language accept any added code; `uv run --project backend lingo status --json` shows which are added.
You (Gemini CLI, Claude Code, Codex, …) can operate it through `/lingo <mode>`.

## Ground rules

1. **Never edit the SQLite files directly** (`data/lingo.db`, `data/dictionaries.db`). Read and change data only through
   the CLI: `uv run --project backend lingo <command> --json`. Later modes write a proposal file and apply it with
   `--apply`, which validates it first.
2. **No flashcards, ever.** Do not suggest review decks, spaced repetition, Anki or "due" words. Saved words come back
   through content and the tutor.
3. **Level estimates are ranges with a confidence value.** Never present them as exact.
4. Personal data stays local. Do not paste database contents, CSVs or reports into web searches or external tools.
5. Design and roadmap: `docs/ARCHITECTURE.md`. Schema: `docs/schema.sql`.

## Modes

The router is `modes/_shared.md`; each mode's playbook is `modes/<mode>.md`.

| Mode | Status | What it does |
|---|---|---|
| `status [lang]` | ready | Hours, today vs goal, recent trend, starting level range |
| `import` | ready | Re-sync the Immersion Tracker CSVs |
| `doctor` | ready | Check the environment and explain any problem |
| `recommend [lang]` | ready | Top i+1 picks with reasons |
| `update-content [lang]` | ready | Discover new videos and articles at your level |
| `evolve` | ready | Weekly recalibration and progress report (you propose, the app validates) |
| `plan-week`, `tutor-brief` | ready | Plan the week; edit next week's tutor brief |
| `release` | ready | Maintainers: publish a GitHub release with the signed APK, only if the app changed, after a yes |

If asked for a mode that is not ready, say which phase delivers it and offer what is available now.

Useful read-only commands for any mode: `uv run --project backend lingo dict list --json` (installed dictionaries),
`lingo level show --json` (recent Level Lab tests with every answer). `lingo level rescore` scores an older vocabulary
test again with the current model as a dry run; add `--apply` only after the user says yes (docs/LEVEL_LAB.md).
`lingo level simulate` measures the test's accuracy on simulated learners (no user data; read-only).
The Level Lab test runs on the computer only, and only once the chosen AI passed its marking check in Settings → AI.
`lingo changes status --json` and `lingo changes verify --json` show the change log every device keeps of the
user's data and check that replaying it rebuilds the same data (docs/SYNC.md). Both are read-only.
`lingo changes import` and `lingo changes folder` merge another device's changes into the user's data: run them only
after the user says yes (`export` only writes a file). Never ask for, store or print the user's sync passphrase.
`lingo data backups --json` shows when and where this computer backs itself up and the backups there (read-only);
`lingo data schedule` changes that and `lingo data import` restores a backup: only after the user says yes.
Never start a Level Lab test on the user's behalf. Tests are answered by the user in the app.

## Running the app

- `npm run dev`: API on http://127.0.0.1:8787 plus the web app on http://localhost:5173
- `npm run start`: build and serve everything on http://127.0.0.1:8787
- `npm test`: backend tests plus the frontend typecheck
