# How Lingo OS picks what you watch, read and listen to next

The recommender is the heart of Lingo OS. Its job is to answer one question well:

> **Of everything you could spend your next 20 minutes on, which will teach you the most that you'll actually understand and enjoy?**

This page explains how it answers that, in plain words, with worked examples. The code is in `backend/app/services/recommend.py` (assembling the lists), `ranker.py` (the scoring and the list building), `taste.py` (what you enjoy), `calibration.py` (your level), and `engine/memory.py` (how well your words are sticking).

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

## 1. Can you follow it? (level fit)

Every measured item has a **coverage**: the share of its running words you probably know. It's computed from each word's frequency, your vocabulary profile, the statuses you've set, the memory model, and how often you've heard the word in things you actually watched (counting the share you got through, not whole items).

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
| **recent** | news and podcast episodes from the last weeks | 0 … 1 | 0.3 |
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

Learned from what you do, with no ratings needed. When you do give one, the **thumbs up / down** at the top of a video, episode or article (`POST /api/content/{id}/opinion`), it outweighs the time spent: a like counts as the strongest engagement there is (+1.3, like watching it through and coming back), a dislike as the strongest against (−1, like *Not interested*). A disliked item also leaves every suggestion list for good, but stays in your history (`taste.engagement`, `recommend.candidates`).


- **Channels, sites and shows** you finish, come back to, like, dislike or dismiss. Each has a belief (a Beta distribution) about how likely you are to enjoy its next item. A channel you love scores high; one you've given up on, low. One you've never tried could be anything, so it's explored (section 5).
- **Lengths** you tend to finish (under 6 minutes, 6–12 minutes, and so on).
- **Formats** you finish: documentaries, interviews, vlogs, news, lessons and so on (the labels in [SEARCH.md](SEARCH.md#3-variety-in-the-suggestion-lists)). Cards you pass by again and again count weakly against their format.
- **Topics**, the content words of what you enjoyed, seen three ways:
  - **long-term**: everything you enjoyed, so your lasting interests;
  - **lately**: the last few weeks, with a half-life of 7 days, so a new interest shows up within days;
  - **one thing at a time**: each of the 24 things you enjoyed most recently is kept on its own, so two different interests (football and cooking) don't blur into a middle that's neither. A candidate close to any one of them counts, and its card says so: *"because you watched “Einsam im Ausland?”"*. Things you dismissed, disliked or left at once are kept the same way, and a candidate close to them counts against.
- **Re-uploads.** A candidate with nearly the same words as something you've watched (closeness 0.6 or more), from another channel, is most likely a copy of it. It sinks, and its card says *"looks a lot like …, which you've watched"*. On a real library, a Polish re-upload of a German series episode went from the first screen to place 1,636.

Together they multiply the score by ×0.45 … ×2.2. Signals fade with a half-life of 120 days, so your taste can change.

**What kind of content you consume** is learned too. It shapes how the lists are mixed rather than single scores:

| Learned | From | Used for |
|---|---|---|
| **kinds**: your time on videos, podcasts, reading, manga | minutes spent, half-life 45 days | Today's places per kind (section 5) |
| **native share**: how readily you take to content made for native speakers, against content for learners | how often you open and finish each, per card shown, not how much of each you were shown | the share of native content each list aims for, kept between 30% and 80% |
| **exploring rate**: how often the first thing you tried from a new channel or show worked out | first tries only, with a Beta(1, 1) prior | how often a list explores: every 4th place if new finds usually work for you, every 8th if they rarely do (every 5th until there are 8 signals) |

The exploring rate is measured on what you did try, not on how many new things you were shown. Otherwise a list that explored little would teach itself to explore even less.

The dashboard's **What your suggestions learned** card shows all of this: channels, topics, what you've been into lately, your time per kind, the formats you finish, the native share and the exploring rate.

## 4. The score, and a worked example

> **score = fit × freshness × confidence × taste × exp(Σ weight × part)**

*Freshness* is ×1.25 for something you started and haven't finished. *Confidence* is 1 for measured items.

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
- one **channel or site** takes at most 2 of any 8 neighbouring places while others are waiting;
- within a screenful (24 places), a channel or site **tires**: each of its items already placed there costs it a little more (×0.67 per item). The channel you like most still comes up most often, but no longer takes a quarter of the screen;
- the best waiting item of each of the **10 next-best channels** competes for every place, however far down the list it is. A channel scored well below a hundred close fits from four others still gets a place on the first screen.

On a real German library (2,068 videos), the first 24 places of Watch went from 11 channels, with 6 from one, to 18 channels, with at most 3 from one. The first 60 places went from 15 channels to 33.

Content outside your band isn't left out: the 6th place and every 8th after it go to it, mostly **challenges** above your level and sometimes something **easy**, each marked on its card. Each comes from a channel not already on screen when there's one near the top.

**Exploring.** Exploring places start with the third and come every 4th to 8th place after it, as often as new finds tend to work out for you (section 3). Each goes to the most promising item the model is **unsure** about: one whose level is only estimated, or from a channel or show you've never spent time on. The best few of those compete wherever they are in the list. That's how it keeps discovering what you like, and how estimated finds get a chance to be measured. These picks say *"something new to try"*.

```mermaid
flowchart LR
  P1["1 · best"] --> P2["2 · best, not like 1"] --> P3["3 · explore:<br/>best unknown"] --> P4["4 · best, not like 2–3"] --> P5["…"] --> P8["8 · explore<br/>(if every 5th)"]
```

**Today** takes the same list with your remaining daily minutes in mind: items that fit the time left get ×1.15, and ones more than twice as long ×0.8. The list is then rebuilt, so it keeps its variety and its exploring places. Each **kind** gets places in proportion to your recent time on it, smoothed so that a kind you haven't tried yet still gets one place, and capped at 75% of the list. Someone who mostly watches videos gets mostly videos, with a podcast and something to read mixed in. Today also takes at most 2 per channel, and includes one stretch and one comfortable pick when there are some.

## Up next

Beside a video or podcast episode, and at the end of a text, **Up next** works like a video site's: the next one in its series first, then more from the same channel, show or site, then things on a similar topic. A podcast episode or an article on the same subject can join a video's list (at most 2), and the card says so: *"on a similar topic, as something to read"*. Each pick is also scored like every other suggestion (level, taste, words), and nothing you've finished, dismissed or disliked appears. Its cards count as shown, so passing them by teaches the suggestions too. It takes about 20 ms (`recommend.related`, `GET /api/content/{id}/related`).

## 6. It learns how much each part matters to you

The starting weights in section 2 are educated guesses. Once a day the app checks them against what you actually do: of the cards it showed you, what did each lead to? It fits a **logistic regression** (from each card's parts) with a **prior** on the starting weights, so a handful of clicks only nudges them, while hundreds of clicks can move them a long way. Each weight stays between ×0.25 and ×2.5 of its starting value.

A click is not the whole story, so the outcome is graded rather than opened or not:

| What the card led to | Outcome |
|---|---|
| not opened | 0 |
| opened, nothing more known | 0.5 |
| opened and left almost at once | 0.1 |
| watched or read through | 1.0 |

In between, it scales with how much you engaged (`ranker.outcome`). Recent cards count more, with a half-life of 60 days: what you reach for changes, and the weights follow.

Example: if you keep opening the items that bring back your learning words and ignore the "dense with new words" ones, the reinforce weight goes up and learn goes down, and your lists follow.

Skipping is the outcome here, not a feature, so its weight isn't fitted. Nothing leaves your machine: the fit runs on your laptop or server, in `ranker.fit_weights`.

## 7. Podcasts

Episodes of the shows you follow are suggested on the **Podcasts** tab by the same scoring. Two parts matter especially here: **series** (the next episode of a show you're working through) and **recent** (new this week). An episode with a publisher transcript is measured at once. Others are estimated from the show's measured episodes until Whisper transcribes them, a few a day. It takes them in the order of your own Listen list, so the episodes you're most likely to play are measured first.

With no search typed, the podcast directory shows podcasts for learners alongside ones for native speakers on a few topics a day. Topics in the formats you finish come up on more days (talk shows on about 9 days in 10 for someone who finishes interviews, against 2 in 3 by plain rotation). Every topic still comes up.

## Discovery follows you too

What's found next leans toward what you finish. It leans; it never narrows:

- **Video searches.** Of each run's searches for native content, half lean toward the formats you finish (a weighted draw: a format you always finish is up to about 4× as likely to come first as one you have no feeling about). The other half keep rotating through every format and topic. One search per run stays for learner content. AI-written searches are told which kinds of video you finish.
- **Article feeds.** A site whose articles you read gets up to twice its share of each run's new articles, and one you leave gets less, on top of how often its articles land at your level.

## 8. What the recommender never does

- **No flashcards, no review queue, no "due" lists.** Words come back only inside real content.
- **No exact levels.** Coverage and level estimates are shown as approximations (≈), and levels elsewhere as ranges with a confidence.
- **No sending your data out.** All scoring, taste and fitting runs on your own laptop or server.

## Where to look in the code

| Piece | File |
|---|---|
| candidates, Today (kind quotas), feeds, Up next (`related`), reasons, breakdown, learned weights trigger | `backend/app/services/recommend.py` |
| parts, list building (fatigue, channel heads, exploring), graded and recency-weighted weight fitting | `backend/app/services/ranker.py` |
| learner / native and format labels, challenges placed in the list | `backend/app/services/variety.py` |
| taste (channels, lengths, formats, topics and interests, kinds, native share, exploring rate, Thompson sampling) | `backend/app/services/taste.py` |
| discovery steered by taste | `backend/app/services/discover.py` (`_queries`, feed weights), `podcasts.py` (`_browse_topics`, `to_transcribe`) |
| a shelf's list in the terminal, with variety counts | `uv run --project backend lingo feed --lang de --shelf watch --json` |
| your ideal coverage, bands, the lopsided fit | `backend/app/services/calibration.py` |
| coverage of an item for you | `backend/app/services/content.py` (`score_item`) |
| estimated levels (channels / shows) | `backend/app/services/catalog.py`, `backend/app/services/podcasts.py` |
| word memory | `backend/app/engine/memory.py` |
| tests (incl. a 1,500-item speed check) | `backend/tests/test_ranker.py`, `test_recommendation.py`, `test_learning.py` |
