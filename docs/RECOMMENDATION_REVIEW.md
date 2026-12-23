# How the recommendations can improve

A review of the ranking described in [RECOMMENDATION.md](RECOMMENDATION.md), done on 2026-12-23. **All eleven changes
are built** (2026-12-23), on the computer and the phone; [RECOMMENDATION.md](RECOMMENDATION.md) describes the result. The
findings below are how it was before.

Measured on the same library, before → after: things already watched or heard among the first 150 places, videos 4 → 0,
podcasts 2 → 0; subjects in the first 24 places of Watch (effective number) 6.0 → 8.4, of Read 3.1 → 5.5. Podcasts stay
at about two shows: only following more changes that. Read stays mostly news further down until the new sites have been read.

The evidence is of three kinds, and each finding says which it rests on:

* **code**: what `backend/app/services` (`recommend`, `ranker`, `taste`, `variety`, `discover`) does;
* **library**: the top of the lists for one real German library (2,526 videos, 848 episodes and 150 texts to suggest; the
  first 200, 200 and 150 looked at), as counts only;
* **simulation**: 40 made-up learners with 600 cards each, run through the real `fit_weights`.

One library is one learner. The counts show what goes wrong there, not how often it does elsewhere.

## In short

The design is sound: level first, then taste, then variety, all explainable. Five things hold it back.

1. **What it learns from your choices is skewed**, so it ends up trusting its best signals less.
2. **It can't be told what you like.** Everything is inferred, and slowly.
3. **Its variety labels are too coarse to steer by.** Most videos get the same one.
4. **The catalogue is narrow for reading and podcasts.** No ranking can fix that.
5. **"Too hard" is read as "didn't like it".**

## Findings

### 1. The learned weights are fitted on the wrong moment (code, simulation)

Once a day the app looks at every card you were shown and fits how much each part (`learn`, `reinforce`, `series`…)
mattered. But it works the parts out **as they are now**, not as they were when you saw the card. Watching something
changes them: the next episode you watched is no longer "next", its words are fresh in memory again, and some are now
known. So the things you chose always look as if they had little to offer.

| Simulated learner | Weight | Hand-set | Fitted on parts as shown | Fitted as today |
|---|---|---|---|---|
| Prefers videos that teach more | learn | 0.55 | **1.20** | **0.36** |
| Ignores all of it | learn | 0.55 | 0.32 | 0.14 |
| Ignores all of it | series | 0.45 | 0.29 | 0.13 |
| Opens whatever is near the top | learn | 0.55 | 0.67 | 0.31 |

The first row is the harm: someone who clearly prefers videos that teach more ends up with that preference counted
*less* than for a brand-new user. How much watching changes `learn` and `reinforce` is assumed in the simulation; that
`series` drops to zero follows from the code. In the real library, `learn` has gone from 0.55 to 0.40, which fits this
but doesn't prove it.

The last row is a second skew: cards near the top get opened because they're near the top. The fit doesn't know a card's
place, nor its level fit and taste, so it credits the parts.

### 2. Taste is inferred only, and hits its ceiling (code, library)

* There is nowhere to say "more history, less football" or "not this channel". The database has an `interests` table
  (language, topic, weight), which already syncs. **Nothing reads or writes it.**
* × means "hide this". It also counts fully against the channel, its format and its topic, and you can't say which you meant.
* The taste multiplier stops at 2.2, and over 20% of the first 200 videos are at that ceiling. Among your favourites it
  can no longer tell which you like more.
* Tastes belong to one language. Start Spanish after a year of German and the app knows nothing about you.

### 3. Topics hardly take part (code, library)

A topic is known only for items whose words were analysed. Most of the catalogue is estimated from its channel, so it has
none, and its title and description aren't used instead. Suggestions citing a topic: 18 of the first 200 videos, 2 of 200
episodes, 2 of 150 texts.

### 4. Variety (code, library)

| List | Formats, as labelled | Formats that count* | Sources that count* | Made for natives |
|---|---|---|---|---|
| Watch (200) | 130 lesson, 38 unknown, 32 others | 3.3 | 48 of 78 | 28% |
| Listen (200) | 162 talk, 38 others | 2.5 | 2.1 of 3 | none |
| Read (150) | 141 news, 9 others | 1.3 | 4.9 of 9 | – |

\* The number of equally common kinds that would be as varied (exponential of the entropy).

* **"Lesson" is mostly a default.** Any video from a learner channel gets it when its title says nothing else. Only 17 of
  the 130 say so themselves. So the variety step sees a cooking video and a grammar lesson as the same kind, and enjoying
  one raises both.
* **Near-copies aren't spotted among the suggestions**, only against what you've watched. 30 of the 150 reading
  suggestions are daily issues of one series with the same title but for the date; 8 are in the first 40. Old issues of
  a daily bulletin aren't 30 different suggestions.
* **Little stretch.** 194 of the first 200 videos are "just right" and 5 are above your level, though challenges
  are meant to get regular places.
* **Nothing new gets tried at the top.** None of the first 60 videos is an estimated one, so the large unmeasured part
  of the catalogue rarely gets a chance to prove itself.
* **Reading and listening are short of supply**: nine sites, nearly all news, and three shows with one of them filling
  half the list. This is a discovery problem.

### 5. "Too hard" counts as "didn't like it" (code)

Leaving a video within its first tenth gives −0.4 to its channel, format and topic, even when it was above your level. A
learner reaching for a favourite native channel too early teaches the app to hide that channel, just when it should come
back in a few months.

### 6. The phone ranks more simply (code)

The phone has the level fit, but not taste, the parts or the variety step. After a sync it starts from the computer's
last order; used alone, it goes by level. With phone and laptop independent, the phone needs the real ranking.

## What to change, in order

| # | Change | Fixes | Size |
|---|---|---|---|
| 1 | **Remember each card's parts, fit, taste and place when it's shown**, and fit on those, with fit, taste and place taken into account. Until enough are stored, go back to the hand-set weights | 1 | medium |
| 2 | **"Your interests"**: pick topics and formats (more / less), stored in `interests`; asked once when starting a language, skippable, changeable in Settings at any time. Counts as a head start that your behaviour can outweigh | 2, 3 | medium |
| 3 | **Say why on ×**: *Not this one* · *Less from this channel* · *Less of this topic* · *Too hard* · *Too easy*, with Undo. Muted channels are listed in Settings | 2, 5 | small |
| 4 | **Separate level from liking**: leaving something above your level says little about taste; the channel waits until its level fits | 5 | small |
| 5 | **Group a series**: one card for a daily bulletin (its latest issue), and never two near-identical titles close together | 4 | small |
| 6 | **Better labels**: "lesson" only when something says so; a separate *subject* (food, history, travel…) from title, description and channel, for estimated items too | 3, 4 | medium |
| 7 | **Aim for your own mix**: each screen reflects your shares of format, subject, source, and learner or native, plus a set share of new things. A **More familiar ↔ More surprising** control sets that share | 4 | medium |
| 8 | **Widen discovery where a shelf is thin**: when one site, show or format passes a third of a shelf, look for other kinds first (magazines, stories, science; native podcasts) | 4 | medium |
| 9 | **Soften the ceiling** (a curve instead of a cut at 2.2) | 2 | small |
| 10 | **Share tastes between languages** for formats, lengths and subjects, faintly, until the new language has its own | 2 | small |
| 11 | **Move the full ranking to the phone**, checked against the computer's answers as the engine is today. After 1–7, so it's ported once | 6 | large |

### Variety, as a target

Today variety is a penalty for resembling the last few cards. That avoids repeats side by side but not a list that is 65%
one thing. Change 7 adds a target for the whole screen (known as *calibrated recommendations*). For each place, pick the
item that best trades its score against how far the screen's mix is from the target:

* **shares**: from your own time over the last weeks, with your stated interests as the starting point;
* **a floor**: no format or subject you haven't turned down falls to zero;
* **limits per screen of 12**: at most 3 from one source, 1 per series, at least 2 new to you and 1 above your level
  (when there are any).

### Preferences, in order of strength

1. What you said (muted, more of, less of) always holds. A mute is a rule, not a weight.
2. What you did (finished, came back, liked) moves the score most of the time.
3. What you didn't do (scrolled past) counts little, and fades.

`Why this?` should name the preference that applied, with a way to change it there.

## How to know it worked

Measured on the device, never sent anywhere:

* **of the first 12 cards**, how many you opened, and how many of those you got a third of the way through;
* **variety**: the "that count" figures above, for the first 24 cards;
* **subjects and sources you actually spent time on** in a month: variety shown but never chosen is no gain;
* **× presses** per 100 cards shown.

Before a change ships, replay it: rank the library with the old and the new code and compare those figures. The simulation
above should become a test for change 1. With one learner there's too little data for an A/B test, so change one thing at a
time.

## Suggested first step

Changes **1 to 5**. They repair the learning, give you a say, and remove the most visible repetition, without new downloads
or models. One limit: change 1 can't correct the past, as what earlier cards had to offer when shown wasn't kept.
