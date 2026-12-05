# Level Lab: the test (vocabulary)

The vocabulary test estimates how many words you know, as a range, and the CEFR (or JLPT) band and reading level that
size suggests. Code: `backend/app/level/vocab_test.py` (the model and the flow) and `backend/app/level/items.py` (which
words are asked, and their meanings). It is the Level Lab's only test, shown in the app as *Test*; see
[ARCHITECTURE.md §6.12](ARCHITECTURE.md).

## Why version 2

The first version asked "Do you know this word?" and checked every "yes" with a meaning question. On a German learner it
reported C2 and about 29,500 words. A dry-run rescore (`lingo level rescore`) showed why: 14 of the 24 words it asked
were words you can read from English (Klimawandel, Hygiene, Deportation, intuitiv), compounds you can work out from
their parts (Bundesstaat, Schwierigkeitsgrad) or a brand (Motorola). Getting those right at ranks of 10,000–30,000
pushed the frontier up. The meaning options were also weak: glosses carried labels and stray brackets ("arch", "inf",
"to write); to write"), and wrong options were sometimes a different kind of word, so the right one stood out.

## Which words are asked

A word from the frequency list (wordfreq, top 50,000) becomes a test word only if all of these hold:

| Left out | Why | Example |
|---|---|---|
| Cognates | Readable from English, so their rank says nothing about what you learned. A word counts as a cognate when its spelling skeleton matches a real English word in any of its meanings (lowercase, accents off, ß→ss, Cyrillic transliterated, ph→f, th→t, k/z→c, y→i, w→v; equal, a long shared start, or very similar). Japanese katakana words count as loanwords. | stabil, Hygiene, проблема |
| Transparent compounds (German) | Both parts are much more common than the whole, so you can work it out. | Bundesstaat |
| Names | Met as a name, not a word. Common words that are also surnames (Haus, Bauer) stay. | Hugo |
| Forms of a commoner word | Its rank belongs to the lemma. | alta (alto), clases (clase) |
| Accent-dropped spellings | In es, pt, fr, it and ro, informal text often drops accents, so the rank belongs to the accented word. | tenia (tenía) |
| Pointers, rare senses, function words | "plural of …", archaic or vulgar meanings, particles and pronouns. | Freiheiten |

Each meaning is cleaned for the quiz: labels and brackets removed, everyday senses before specialised ones, synonyms
de-duplicated, at most 44 characters. The three wrong options are meanings of the same kind of word (noun, verb,
adjective, adverb) from about the same frequency; one is a word spelled like the test word when there is one
(Leitung → Leistung). No option shares a content word with the right one.

## The model

You know the word at rank *r* with probability `p = 1 / (1 + (r / r50)^k)`. Both r50 (the rank where you know half the
words) and k (how sharply that falls) are estimated together on a 161 × 6 grid. The prior is centred on your current
profile, clipped to 300–12,000 so a broken earlier result cannot pull it to an extreme.

| You … | right | wrong | "I don't know" |
|---|---|---|---|
| know it (p) | 1 − slip − blank | slip (0.04) | blank (0.03) |
| don't (1 − p) | ε + (1 − ε)·γ/4 | (1 − ε)·γ·3/4 | (1 − ε)(1 − γ) |

* γ, how often you guess rather than say "I don't know", comes from the made-up words (shown at fixed positions; any
  meaning chosen for one is a guess), with a Beta(1, 5) prior.
* ε = 0.08 is the chance of working out an unknown word (a related word, its parts).
* A right answer also carries its time. A recognised word is quick (85%); a worked-out one is quick only 35% of the time.
  "Slow" means more than 2.2 × your median time on the commonest words you got right (between 4.5 and 12 s), so a slow
  reader or phone isn't penalised everywhere.

The first three words are at ranks 700, 2,500 and 8,000. After that, each word comes from one of the three ranks with
the most expected information about (r50, k), with a little jitter so no two tests are alike. The test stops when the
90% range of your vocabulary is within ×1.9, after at least 30 words and at most 50. You can finish after 12 words,
with a wider range.

## The result

* Vocabulary: the median with its 5–95% range, and the CEFR/JLPT band of each (`band_for_size`).
* A knowledge curve: the estimated share known in each frequency band (top 1k, 1–2k, 2–4k, 4–8k, 8–16k, 16–32k), with
  its range and what you answered there.
* The words: knew (quick and right), worked out (slow and right), missed, didn't know, with their meanings.
* Your profile gets the new r50, k and size. A quick right answer marks a word known. A slow one marks it familiar, but
  only if it was new, seen or learning. Missed words are noted as met. No word is moved down, and nothing becomes a
  review item.

## On the phone

The phone runs the same test with the same model (`frontend/src/local/leveltest.ts`, checked against this one by
`npm test` in `frontend/`). It has no dictionary to make questions from, so the computer builds it a pool of about 240
test words, chosen and given wrong meanings exactly as above, plus made-up words (`app/sync/phone_packs.py`). The
phone picks each next word from that pool, the one nearest the most telling rank. Once the pool has arrived (after a
sync), a test works with no connection. Its result reaches the computer with the next sync.

## Older results

`uv run --project backend lingo level rescore --lang de` scores your latest finished test again with this model,
leaving out the words version 2 would not ask, and shows what changed and why. It changes nothing unless you add
`--apply`, which needs at least 12 remaining words. For a test whose words were mostly cognates, retaking the test is
the better fix.

`lingo level show --lang de --json` lists recent tests with every answer (read-only).
