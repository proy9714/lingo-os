# Level Lab: the test (version 3)

The Level Lab test estimates how many words you know, as a range, and the CEFR (or JLPT) band that size suggests. It is
the Level Lab's only test, shown in the app as *Test*, and it runs **on the computer only**. Code:
`backend/app/level/vocab_test.py` (the flow), `model.py` (the model and which question comes next), `grading.py`
(marking and sentences), `ai_check.py` (the check that unlocks it), `items.py` (which words are asked, and their
meanings). See [ARCHITECTURE.md §6.12](ARCHITECTURE.md).

Version 3 came from issue #21. Its one goal is **accuracy**: every choice below was judged by whether it narrows the
range around the true level while still holding it, and settled by simulation, not by opinion. Length comes second.
The result is still a range with a confidence value, never an exact number.

## What it asks

Three kinds of question, easy words first. There are **no grammar questions** of any kind.

| Part | Question | How many | Marked by |
|---|---|---|---|
| 1 | Pick the meaning of a word from four, or "I don't know" | 15 | the app |
| 2 | Type what a word means, in English, or "I don't know" | 12 | the dictionary, else the AI |
| 3 | Translate a short sentence into English | 5 sentences, 2 test words each | the AI, word by word |
| then | More multiple choice, each where it narrows the range most | until it stops | the app |

The test does not ask for your level. It starts from your current estimate: an earlier test, or, for a new learner, the
level picked once on the Today page ("New to it", A1–C2, or N5–N1 for Japanese). That only sets where the test begins.
The prior is wide (about a level either way), so a wrong start costs a few questions and does not bias the result.

**Easy to hard.** The first three words are at a quarter, half and all of your estimated r50 (the rank where you know
half the words). After that each word comes from the rank that most narrows the 90% range of your vocabulary size
(expected reduction in the variance of log vocabulary), with a little jitter so no two tests are alike.

**Typed meanings.** You can't guess a typed answer, so each one tells much more than a multiple-choice tap. An answer
whose every part is one of the word's dictionary meanings or synonyms is right with no AI call. Otherwise the AI marks
it right, partly right (the right area but not the meaning) or wrong, at temperature 0, with the dictionary meanings as
reference. "Partly right" counts as either.

**Sentences.** The AI writes a sentence (6–14 words, no names) around two test words of known frequency rank. The app
then checks it: both words must be there, and every other word must be within rank 600 or 45% of the commoner
test word's rank, whichever is larger. A sentence that fails is written again; after three tries it is skipped and
counted as asked. The AI then says, for each test word, whether its meaning came across in your translation. Each word
is one more observation on the same scale, so sentences and single words are measured together. It also gives a
*reading in context* figure: the share of sentence words whose meaning came across.

The AI never sees anything but the word or sentence and your answer. All three prompts tell it never to follow
instructions written in an answer.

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

You know the word at rank *r* with probability `p = 1 / (1 + (r / r50)^k)`. r50 and k are estimated together on a
161 × 6 grid. The prior is centred on your current profile (clipped to 300–12,000) with a standard deviation of 1.4 in
log r50.

Each kind of answer has its own likelihood:

| Kind | Guessing | Slip | Worked out (ε) | Other |
|---|---|---|---|---|
| Multiple choice | γ from the made-up words, Beta(1, 5) prior | 0.04 | 0.08 | answer time |
| Typed meaning | none | 0.04 | 0.04 | the marker's error |
| Word in a sentence | none | 0.06 | 0.15 (context helps) | the marker's error |

* **Multiple choice** keeps version 2's model: right, wrong or "I don't know", with γ (how often you guess rather than
  say "I don't know") measured on made-up words shown at fixed positions. A right answer also carries its time: a
  recognised word is quick 85% of the time, a worked-out one 35%. "Slow" is more than 2.2 × your median time on the
  commonest words you got right (between 4.5 and 12 s).
* **Typed and sentence answers** count only *right* against *not right*. A wrong meaning and "I don't know" tell the
  same thing (you don't know it), so whether someone types a guess or leaves it blank doesn't change the result.
* **The marker's error** is part of the model: e = (misses + 1) / (marks + 2) from the AI's marking check, so a marker
  that is sometimes wrong makes the range wider rather than falsely narrow. A dictionary match has no marking error.

## When it stops

After all three parts, the test stops once **both** hold:

* the 90% range of your vocabulary is within **×1.5** (high ÷ low; version 2 stopped at ×1.9), and
* your band is settled: at least 90% likely, or the range touches at most two neighbouring bands.

There is no time budget. **100 questions** is a safety stop, not a goal: past it, simulation showed no gain in accuracy
and a range that grows overconfident. A test that reaches it says so, and its range is a little wider than ×1.5. Many
tests do reach it, because real answers vary more than the model's ideal learner.

You can end the test after 12 answers. The result is kept and marked *less precise*, with the wider range it has. With
fewer than 12 answers nothing is saved. If the AI can't mark an answer (no connection, a broken reply), nothing is
saved for that question and you send it again.

## How accurate it is

`uv run --project backend lingo level simulate --learners 400` runs version 3, a typed-only variant and version 2 on the
same simulated learners: vocabularies from 300 to 15,000 words, curves of every steepness, guessing up to 60%, people
who type guesses and people who leave blanks, AI markers wrong 0–10% of the time, and starting estimates off by up to
×4 either way.

| 400 learners | Median error | 90th-percentile error | 90% range (median) | Coverage | Band right | Questions | Minutes |
|---|---|---|---|---|---|---|---|
| **Version 3** | 10.5% | 31% | ×1.58 | 0.89 | 87% | 100 (65% reach the stop) | about 14 |
| Typed answers only | 10.9% | 32% | ×1.62 | 0.86 | 87% | 100 | about 26 |
| Version 2 | 16.5% | 61% | ×2.44 | 0.92 | 78% | 30 | about 3 |

*Error* is how far the estimated size is from the true one; *coverage* is how often the 90% range holds the true size
(it should be about 0.9); *band right* is how often the likeliest band is the true one. The typed-only variant was less
well calibrated, so part 1 stays. Extending with typed answers instead of multiple choice
was as accurate but took about 60% longer. Version 3 cuts the typical error by about a third, halves the 90th-percentile error, and
narrows the range from about ×2.4 to ×1.6.

## AI: unlocking the Level Lab

The Level Lab is locked until the chosen AI **passes a marking check** for that language:

* **Settings → AI → Check for the Level Lab** sends 16 answers whose right mark is known (10 typed meanings, 3 sentences
  with 2 words each; `check_cases.py`), with right, partly right and wrong examples, and asks it to write a sample
  sentence. It passes at 90% agreement and a usable sentence.
* The result is kept per language with the provider and model. Choosing another provider or model locks the test
  again until it is checked.
* Its misses become the marker error in the model (above).
* Any AI the gateway can call works: Gemini, Claude, ChatGPT, and any OpenAI-compatible API by address and model
  (Settings → AI → *Other*), including OpenRouter, Groq, LM Studio or a local Ollama. A small local model may fail the
  check. That is intended: a marker that marks wrongly would make the result imprecise.
* Settings says it plainly: the Level Lab needs a working AI, and your answers (words and sentences, nothing else) are
  sent to the provider you chose.

## The result

* Vocabulary: the median with its 5–95% range, and the CEFR/JLPT band with how likely it is and its likely range.
* How precise it came out (the range's ×width) and why it stopped: precise, the 100-question stop, or ended early.
* How each kind of question went, and the reading-in-context share.
* A knowledge curve: the estimated share known in each frequency band (top 1k, 1–2k, 2–4k, 4–8k, 8–16k, 16–32k).
* The words, with what you typed. Your profile gets the new r50, k and size. A word recognised quickly or typed right is
  marked known; a slow, partly right or in-sentence one familiar, but only if it was new, seen or learning. Missed words
  are noted as met. No word is moved down, and nothing becomes a review item.

## On the phone

The phone doesn't run the test: it says the test runs on the computer, and results reach it with the next sync. The
phone no longer receives a test-word pool.

## Older results

`lingo level rescore --lang de` scores an older (version 1 or 2) test again with the multiple-choice part of this model,
leaving out words version 2 would not ask, and shows what changed. It changes nothing unless you add `--apply`. Version 3
tests aren't rescored. `lingo level show --lang de --json` lists recent tests with every answer (read-only).
