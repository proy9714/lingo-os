# How Lingo OS picks what you watch, read and listen to next

The recommender is the heart of Lingo OS. Its job is to answer one question well:

> **Of everything you could spend your next 20 minutes on, which will teach you the most that you'll actually understand and enjoy?**

Two rules come before everything else:

1. **Nothing you've already watched, read or heard is ever suggested** (section 0).
2. **Your history is kept, and it's what the suggestions learn from** (sections 3 and 6).

(The review that led to the current design is [RECOMMENDATION_REVIEW.md](RECOMMENDATION_REVIEW.md).)

This page explains how it answers that, in plain words, with worked examples. The code is in `backend/app/services/recommend.py` (assembling the lists), `ranker.py` (the scoring and the list building), `taste.py` (what you enjoy), `history.py` (what you've had and what you were offered), `preferences.py` and `feedback.py` (what you say you like, and why you pressed ×), `subjects.py` and `variety.py` (what each thing is), `calibration.py` (your level), and `engine/memory.py` (how well your words are sticking).

We call the approach **Comprehensible Input Value**: for each item, *how much comprehensible learning it gives you per minute, times how likely you are to engage with it*. Then the list is built place by place, not just sorted.

## The whole pipeline

```mermaid
flowchart LR
  D["Discovery<br/>channels, searches, feeds,<br/>podcasts you follow"] --> M["Measure<br/>transcript or text → words →<br/>coverage for you"]
  D --> E["Estimate<br/>(not measured yet):<br/>from the channel or show"]
  M & E --> S["Score each item<br/>fit × confidence × taste ×<br/>exp(Σ weight · part)"]
  S --> B["Build the list<br/>place by place: variety,<br/>no repeated words, exploring"]
  B --> T["Today · Watch · Podcasts · Read"]
  T -- "what you open, finish,<br/>skip, rate, look up" --> L["Learn<br/>weights, taste, level,<br/>word memory"]
  L --> S
  L --> B
  L -- "formats and sites<br/>you finish" --> D
```

Everything you do feeds back in: what you open, how much of it you finish, what you scroll past, how hard you rate things, and which words you look up. It shapes three things: each item's score, how the lists are mixed (kinds, native share, how often they explore), and what discovery goes looking for next.

**The phone ranks for itself.** `frontend/src/local/ranking.ts` and the files beside it are the same ranking, working on the phone's own copy of your data, paired or alone. Tests check that both give the same list and the same scores for the same history (`test_phone_copy.py`, `frontend/tests/ranking.test.ts`). What the phone can't know by itself, the words of things only a computer analysed, comes along with a sync.

## 0. Never the same thing twice

A suggestion is always something new to you. Gone for good is anything you:

- spent **a minute** on, or got **5%** into, or finished;
- marked as watched, read or heard, or that's in a history you imported;
- hid with ×, or gave a thumbs down.

So is **another copy** of it: the same title on another channel (when it's long enough to be telling), the same short title from the same source, or nearly the same words (a re-upload). Opening something for a few seconds by mistake doesn't count.

What you started and didn't finish has a row of its own on Today, **Continue**, so it isn't lost and doesn't take a suggestion's place (`history.unfinished`, `GET /api/continue`). It leaves that row after 45 days without a look (180 for books and manga).

## 1. Can you follow it? (level fit)

Every measured item has a **coverage**: the share of its running words you probably know. It's computed from each word's frequency, your vocabulary profile, the statuses you've set, the memory model, and how often you've heard the word in things you actually watched (counting the share you got through, not whole items). A word that no frequency list has (a rare verb form, say) counts as about as common as the word it is most likely a form of (`frequency.py` `guessed_rank`); Arabic is looked up without vowel marks.

Research on comprehensible input says you understand and learn best somewhere around **90–98% coverage**. Below that it's a struggle; well above it there's little left to learn. Your personal ideal is learned from your **difficulty ratings** ("very easy" … "very hard"), separately for listening and reading, because the same coverage feels harder by ear. A weekly review nudges it too.

The **fit** is 1.0 at your ideal and falls off on both sides, but **not evenly**. Something a bit easier than ideal is still pleasant and useful. Something a bit harder is tiring, and you learn less, because there are too many unknowns to work out from context. So the easy side falls off 1.6× more slowly:

```mermaid
xychart-beta
  title "Level fit by coverage (listening, ideal 92.5%)"
  x-axis "coverage %" [80, 82, 84, 86, 88, 90, 92, 94, 96, 98, 100]
  y-axis "fit" 0 --> 1
  line "Lingo OS (lopsided)" [0.15, 0.26, 0.41, 0.59, 0.78, 0.93, 1.0, 0.99, 0.94, 0.86, 0.76]
  line "symmetric (before)" [0.15, 0.26, 0.41, 0.59, 0.78, 0.93, 1.0, 0.97, 0.86, 0.69, 0.5]
```

Bands, from easy to hard: **too easy · comfortable · just right (i+1) · stretch · too hard**. When there's little at your level yet (a new language), the lists are filled with the closest finds, so they're never empty.

**Estimated items.** A video from a channel whose other videos have been measured gets the channel's average (blended with your ideal). A learner channel's label ("A2", "intermediate") shifts it. A podcast episode gets the show's measured average. Estimated items score a little lower (×0.6 to ×0.92, by how much the estimate rests on), and the best-placed ones are measured in the background first.

## 2. What it's worth to you: the parts

On top of the fit, each item gets parts, each 0 when neutral. Together they multiply the score by exp(Σ weight × part).

| Part | What it measures | Range | Starting weight |
|---|---|---|---|
| **learn** | learnable new words per minute, compared with the other suggestions | −0.5 … +0.5 | 0.55 |
| **reinforce** | words you're learning that it brings back, as they start to fade | 0 … 1 | 0.5 |
| **series** | it's the next episode or volume of something you're following | 0 or 1 | 0.45 |
| **recent** | how new it is: it wears off over 14 days for an article, 21 for a podcast episode, 30 for a video | 0 … 1 | 0.35 |
| **named** | a level named in the title ("Hörverstehen A2-B1"), against your range: it says what counting words can't, like how fast people speak. Not fitted | −0.6 … +0.25 | 1.0 |
| **speed** | speech much faster than the videos you finish | −0.5 … 0 | 1.0 |
| **skipped** | a card you've scrolled past several times without opening (fades over 3 weeks) | −1 … 0 | 1.0 |

### learn: new words you're ready for, per minute

Not every unknown word is worth the same. For each word in the item that you don't know yet:

- **Are you ready for it?** Words up to 2× beyond your vocabulary frontier (the rank where you know half the words) are prime. Words up to 8× still count. Very rare words count little: you may never meet them again.
- **Does it repeat in the item?** A word heard once may slip by. Three times, and you'll likely pick it up from context (×0.35 for once, ×0.7 for twice, ×1.0 for three or more).
- **Divided by the minutes it takes you.** That's the video's length, or for texts your own reading pace, measured from what you've read.

Each item's value is then compared with the middle (median) of all suggestions: twice as many learnable words per minute gives +0.5, half gives −0.5.

### reinforce: words that are starting to fade

For every word you're learning (or have as familiar) that the item contains, the memory model ([WORD_PROMOTION.md](WORD_PROMOTION.md)) knows how likely you are to still recognise it. The item gets credit for **how much those words have faded** (1 − recall, summed, saturating after about 6 words). This is how saved words come back without flashcards: through the next good video that happens to contain them, right when meeting them again helps most.

## 3. Will you enjoy it? (taste)

Learned from what you do, with no ratings needed. When you do give one, the **thumbs up / down** at the top of a video, episode or article (`POST /api/content/{id}/opinion`), it outweighs the time spent: a like counts as the strongest engagement there is (+1.3, like watching it through and coming back), a dislike as the strongest against (−1). A disliked item also leaves every suggestion list for good, but stays in your history (`taste.engagement`, `recommend.candidates`).

Leaving something early counts against it only when it was at your level. If it was above it, that says it was hard, not that you disliked it.

- **Channels, sites and shows** you finish, come back to, like, dislike or dismiss. Each has a belief (a Beta distribution) about how likely you are to enjoy its next item. A channel you love scores high; one you've given up on, low. One you've never tried could be anything, so it's explored (section 5).
- **Lengths** you tend to finish (under 6 minutes, 6–12 minutes, and so on).
- **Formats** you finish: documentaries, interviews, vlogs, news, lessons and so on (the labels in [SEARCH.md](SEARCH.md#3-variety-in-the-suggestion-lists)). Cards you pass by again and again count weakly against their format.
- **Subjects** you take to: cooking, travel, history, science, true crime and eleven more, told from the title, the channel and, once it's measured, the words (`subjects.py`).
- **Topics**, the content words of what you enjoyed, seen three ways:
  - **long-term**: everything you enjoyed, so your lasting interests;
  - **lately**: the last few weeks, with a half-life of 7 days, so a new interest shows up within days;
  - **one thing at a time**: each of the 24 things you enjoyed most recently is kept on its own, so two different interests (football and cooking) don't blur into a middle that's neither. A candidate close to any one of them counts, and its card says so: *"because you watched “Einsam im Ausland?”"*. Things you dismissed, disliked or left at once are kept the same way, and a candidate close to them counts against.
- **Other languages.** The formats, subjects and lengths you like in one language count faintly (0.3) in the others, so a new language doesn't start from nothing.

Together they multiply the score by ×0.39 … ×2.6, flattening toward the ends so that two favourites still differ. Signals fade with a half-life of 120 days, so your taste can change.

### What you say counts at once

Learning takes time, and some things are quicker said. **Settings → Your interests** has every subject and format with *More*, *Less* and *Never*, and the channels you've said something about. A new learner is asked once which subjects they like, and can skip it.

- **More** and **Less** move what was learned, and the share of the list it may take. *More* never ends below neutral, *Less* never above it.
- **Never** is a rule: it isn't suggested at all, nor looked for.
- **Familiar · Balanced · Surprising** sets how much a list varies and how often it tries something new.

**×** hides a card at once. **Why?** in the message that follows says what to do with others like it:

| You say | What happens |
|---|---|
| (nothing) | this one is gone; others like it count slightly less |
| Never suggest this channel | nothing from it any more |
| Less about this subject, fewer of this format | the same as *Less* in Settings |
| It looks too hard, too easy | your level window moves; your taste doesn't |
| I've already watched it | it joins your history |

**Undo** takes back both the × and what you said.

**What kind of content you consume** is learned too. It shapes how the lists are mixed rather than single scores:

| Learned | From | Used for |
|---|---|---|
| **kinds**: your time on videos, podcasts, reading, manga | minutes spent, half-life 45 days | Today's places per kind (section 5) |
| **native share**: how readily you take to content made for native speakers, against content for learners | how often you open and finish each, per card shown, not how much of each you were shown | the share of native content each list aims for, kept between 30% and 80% |
| **exploring rate**: how often the first thing you tried from a new channel or show worked out | first tries only, with a Beta(1, 1) prior | how often a list explores: every 4th place if new finds usually work for you, every 8th if they rarely do (every 5th until there are 8 signals) |

The exploring rate is measured on what you did try, not on how many new things you were shown. Otherwise a list that explored little would teach itself to explore even less.

The dashboard's **What your suggestions learned** card shows all of this: channels, topics, what you've been into lately, your time per kind, the formats you finish, the native share and the exploring rate.

## 4. The score, and a worked example

> **score = fit × confidence × taste × exp(Σ weight × part)**

*Confidence* is 1 for measured items.

Three videos, your listening ideal is 92.5%:

| | A: a channel you like | B: very easy, a favourite | C: harder, dense with new words |
|---|---|---|---|
| coverage | 93% | 97.5% | 86% |
| fit | 1.00 | 0.89 | 0.59 |
| taste | ×1.20 | ×1.40 | ×1.00 |
| learn (vs median 1.2 words/min) | 1.8/min → +0.29 → ×1.17 | 0.6/min → −0.5 → ×0.76 | 3.0/min → +0.5 → ×1.32 |
| reinforce | 3 faded words (Σ 2.0) → 0.57 → ×1.33 | none | none |
| **score** | **1.87** | **0.94** | **0.78** |

**A** wins: right at your level, from a channel you like, teaching useful words, and bringing back three words you were starting to forget. **B** is enjoyable but teaches little. **C** teaches a lot, but you'd struggle. If you rate C "comfortable" anyway, your ideal moves down, and next time C-like items score higher.

Every suggestion carries this breakdown. Press **Why this?** under Today's top pick to see it, in words.

## 5. Building the list, place by place

Sorting by score would give you five videos from the same channel about the same topic. Instead the list is built **one place at a time**. Each place goes to the item with the best score after penalties for:

- **looking like the last few placed**: same channel or show, similar topic, same length, same kind;
- **bringing back words the list already brings back**: if A already reinforces *Brücke*, *Fenster* and *Spiegel*, a second item reinforcing the same three is worth less right after it. Spreading them over different items is better spacing.

**Variety of kind and source.** Two more rules apply while the list is built (details in [SEARCH.md](SEARCH.md#3-variety-in-the-suggestion-lists)):

- content **made for learners** and content **made for native speakers** each get a bonus while they hold less than their share of the last 10 places. The share is the one learned from you (section 3), half and half until it's known;
- **formats and subjects** follow your own mix. Each may take its share of your recent time, but at least 22% and at most 50% of the last 12 places (more if you asked for more of it, less if for less). Beyond that, each next item of it costs more;
- a **series counts once**: a daily bulletin shows its latest issue, a numbered series the part after the last one you had. The rest come at the end of the list;
- one **channel or site** takes at most 2 of any 8 neighbouring places while others are waiting;
- within a screenful (24 places), a channel or site **tires**: each of its items already placed there costs it a little more (×0.67 per item). The channel you like most still comes up most often, but no longer takes a quarter of the screen;
- the best waiting item of each of the **10 next-best channels** competes for every place, however far down the list it is. A channel scored well below a hundred close fits from four others still gets a place on the first screen.

On a real German library (2,068 videos), the first 24 places of Watch went from 11 channels, with 6 from one, to 18 channels, with at most 3 from one. The first 60 places went from 15 channels to 33.

Content outside your band isn't left out: the 6th place and every 8th after it go to it, mostly **challenges** above your level and sometimes something **easy**, each marked on its card. Each comes from a channel not already on screen when there's one near the top. Once 30 items are near your level, what's hopelessly above it (a fit under 0.05) takes none of these places and waits at the end.

**What's new** is never far away: when 5 neighbouring places have nothing from this week, the next goes to the best waiting new item, if it's worth at least 35% of what stood there (`variety.keep_fresh`).

**News** takes at most 4 of any 12 neighbouring places in Read, but gives way only to something worth at least 40% of it. A news article at your level isn't pushed down by a text far above it.

**Exploring.** Exploring places start with the third and come every 4th to 8th place after it, as often as new finds tend to work out for you (section 3). Each goes to the most promising item the model is **unsure** about: one whose level is only estimated, or from a channel or show you've never spent time on. The best few of those compete wherever they are in the list. That's how it keeps discovering what you like, and how estimated finds get a chance to be measured. A pick must be worth at least a third of what would stand there otherwise. These picks say *"something new to try"*.

```mermaid
flowchart LR
  P1["1 · best"] --> P2["2 · best, not like 1"] --> P3["3 · explore:<br/>best unknown"] --> P4["4 · best, not like 2–3"] --> P5["…"] --> P8["8 · explore<br/>(if every 5th)"]
```

**Today** takes the same list with your remaining daily minutes in mind: items that fit the time left get ×1.15, and ones more than twice as long ×0.8. The list is then rebuilt, so it keeps its variety and its exploring places. Each **kind** gets places in proportion to your recent time on it, smoothed so that a kind you haven't tried yet still gets one place, and capped at 75% of the list. Someone who mostly watches videos gets mostly videos, with a podcast and something to read mixed in. Today also takes at most 2 per channel, and includes one stretch and one comfortable pick when there are some.

## Up next

Beside a video or podcast episode, and at the end of a text, **Up next** works like a video site's: the next one in its series first, then more from the same channel, show or site, then things on a similar topic. A podcast episode or an article on the same subject can join a video's list (at most 2), and the card says so: *"on a similar topic, as something to read"*. Each pick is also scored like every other suggestion (level, taste, words), and nothing you've finished, dismissed or disliked appears. Its cards count as shown, so passing them by teaches the suggestions too. It takes about 20 ms (`recommend.related`, `GET /api/content/{id}/related`).

## 6. It learns how much each part matters to you

The starting weights in section 2 are educated guesses. Once a day the app checks them against what you actually do: of the cards it showed you, what did each lead to?

**What each card offered is written down when you see it** (`suggestion_log`): its place in the list, how well it fitted your level and taste, and each part above. That matters. Once you've watched something, its words are no longer new and the next episode is no longer next, so working it out afterwards would make everything you chose look worthless. The history is kept for 18 months, stays on your devices, and syncs between them like the rest of your data.

It then fits a **logistic regression** with a **prior** on the starting weights, so a handful of clicks only nudges them, while hundreds of clicks can move them a long way. Level, taste and place in the list also decide what you open, so they take part in the fit, and the parts aren't credited with their work. Nothing moves before 60 cards shown and 8 opened. Each weight stays between ×0.25 and ×2.5 of its starting value.

A click is not the whole story, so the outcome is graded rather than opened or not:

| What the card led to | Outcome |
|---|---|
| not opened | 0 |
| opened, nothing more known | 0.5 |
| opened and left almost at once | 0.1 |
| watched or read through | 1.0 |

In between, it scales with how much you engaged (`ranker.outcome`). Recent cards count more, with a half-life of 60 days: what you reach for changes, and the weights follow.

Example: if you keep opening the items that bring back your learning words and ignore the "dense with new words" ones, the reinforce weight goes up and learn goes down, and your lists follow.

Skipping is the outcome here, not a feature, so its weight isn't fitted. Nothing leaves your machine: the fit runs on your own devices, in `ranker.fit_weights`.

## 7. Podcasts

Episodes of the shows you follow, and new ones from other shows found once a day (`podcast_finder.py`), are suggested on the **Podcasts** tab by the same scoring. Two parts matter especially here: **series** (the next episode of a show you're working through) and **recent** (new this week). An episode with a publisher transcript is measured at once. Others are estimated from the show's measured episodes until Whisper transcribes them, a few a day. It takes them in the order of your own Listen list, so the episodes you're most likely to play are measured first.

With no search typed, the podcast directory shows podcasts for learners alongside ones for native speakers on a few topics a day. Topics in the formats you finish come up on more days (talk shows on about 9 days in 10 for someone who finishes interviews, against 2 in 3 by plain rotation). Every topic still comes up. The learners' half also asks the US directory ("learn german", "slow german"), since many such shows are listed there in English. Shows that stopped publishing come last, and word lists to sleep to are left out.

## Discovery follows you too

What's found next leans toward what you finish. It leans; it never narrows:

- **Video searches.** Of each run's searches for native content, half lean toward the formats you finish (a weighted draw: a format you always finish is up to about 4× as likely to come first as one you have no feeling about). The other half keep rotating through every format and topic. One search per run stays for learner content. AI-written searches are told which kinds of video you finish.
- **Where a shelf is one-sided.** When one site, show, format or subject fills more than a third of a shelf's best places, the search looks for others first.
- **Article feeds.** The list has magazines, stories, science, cooking and more beside the news, each marked with what it's about. A site whose articles you read gets up to twice its share of each run's new articles, and one you leave gets less, on top of how often its articles land at your level.

## 8. What the recommender never does

- **Nothing you've had.** See section 0.
- **No flashcards, no review queue, no "due" lists.** Words come back only inside real content.
- **No exact levels.** Coverage and level estimates are shown as approximations (≈), and levels elsewhere as ranges with a confidence.
- **No sending your data out.** All scoring, taste and fitting runs on your own devices.

## Where to look in the code

| Piece | File |
|---|---|
| candidates, Today (kind quotas), feeds, Up next (`related`), reasons, breakdown, learned weights trigger | `backend/app/services/recommend.py` |
| parts, list building (fatigue, channel heads, exploring), graded and recency-weighted weight fitting | `backend/app/services/ranker.py` |
| learner / native and format labels, challenges placed in the list | `backend/app/services/variety.py` |
| what you've had, Continue, what each card offered | `backend/app/services/history.py` |
| your interests, reasons for × | `backend/app/services/preferences.py`, `feedback.py` |
| subjects | `backend/app/services/subjects.py` |
| the same ranking on the phone | `frontend/src/local/ranking.ts`, `taste.ts`, `labels.ts`, `history.ts`, `preferences.ts` |
| taste (channels, lengths, formats, topics and interests, kinds, native share, exploring rate, Thompson sampling) | `backend/app/services/taste.py` |
| discovery steered by taste | `backend/app/services/discover.py` (`_queries`, feed weights), `podcasts.py` (`_browse_topics`, `to_transcribe`) |
| a shelf's list in the terminal, with variety counts | `uv run --project backend lingo feed --lang de --shelf watch --json` |
| your ideal coverage, bands, the lopsided fit | `backend/app/services/calibration.py` |
| coverage of an item for you | `backend/app/services/content.py` (`score_item`) |
| estimated levels (channels / shows) | `backend/app/services/catalog.py`, `backend/app/services/podcasts.py` |
| word memory | `backend/app/engine/memory.py` |
| tests (incl. a 1,500-item speed check) | `backend/tests/test_ranker.py`, `test_recommendation.py`, `test_learning.py`, `test_history.py`, `test_phone_copy.py`; `frontend/tests/ranking.test.ts` |
