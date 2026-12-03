# Search, infinite scroll and variety: how they work

This covers three things that share one idea. Show what has been found as soon as it is found, and let ranking decide
the order, never what is shown.

- **Search** on Watch and Read: several sources asked at once, results shown as they arrive.
- **Infinite scroll**: one behaviour on every list (Watch, Read, Listen, the library, search results).
- **Variety** in the suggestion lists: learner and native content, many channels and formats, and content off your
  level placed on purpose rather than hidden.

Ranking itself (level fit, what an item teaches, taste) is described in [RECOMMENDATION.md](RECOMMENDATION.md).

## 1. Search

```mermaid
flowchart LR
  Q["POST /api/search<br/>returns at once"] --> P1["Your library"] & P2["YouTube<br/>(Watch)"] & P3["News · Wikipedia<br/>(Read)"]
  P1 & P2 & P3 -->|each page, as it answers| A["Add in arrival order<br/>merge duplicates"]
  A --> S["Videos saved as candidates<br/>(one short write)"]
  A --> M["Measure queue<br/>newest search first"]
  M -->|captions or text → words| L["Level filled in"]
  A & L --> R["GET /api/search/{id}<br/>rank worked out on each read"]
```

**Retrieval and ranking are separate.** `search.start()` creates the search, hands every provider to a thread pool and
returns straight away. Each provider's page is added the moment it answers, in the provider's own order. The page polls
`GET /api/search/{id}`: every 0.6 s while providers are answering, every 1.5 s while levels are being checked, then
not at all. Each read returns every result found so far, with:

- `state`: `measuring` (level not known yet), `ready`, `no_captions`, `other_language`, `failed` (paywall or bot
  check) or `unchecked` (a newer search took over before this one was measured);
- `rank`: (½ + ½ × relevance) × (0.2 + level fit) × taste. Relevance comes from the provider's own position, with a
  small bonus when two providers found it. It is worked out when the results are read, so ranking never holds back
  retrieval. Your taste is loaded in the background, and `ranked` says whether it has been applied yet;
- `pick`: measured, unwatched, in a band near yours (comfortable, i+1, stretch) and ranked ≥ 0.45. The card is
  marked **★ Good pick**, but it never moves.

**Nothing valid is excluded.** A result that is too hard, has no captions, is in another language or can't be read
here stays where it arrived, with a note. The page's default order is arrival order, so cards never jump while you
read. **Best for you** sorts what is on screen once, by `rank`, and later arrivals join at the end.

**Duplicates.** A result's key is its YouTube video id, otherwise its normalised address. Normalising drops http/https,
`www.`/`m.`, trailing slashes and tracking parameters such as `utm_*` and `fbclid`, and keeps the other query
parameters. The same video from your library and from YouTube is listed once, under the provider that answered first.
The other provider is recorded in `also`, which slightly raises its relevance.

**Measuring.** Four background workers measure results. They always take the newest search's highest result first,
so a new search never waits behind an old one. Results of a search you've left become `unchecked` and are no longer
measured. Searching the same words again within 10 minutes reuses the search and puts its unchecked results back in
the queue, unless one of its providers had failed.

**Failures and slow providers.** Each provider reports `running`, `done` (with count and time) or `failed` (with a
short reason), and it is marked `slow` after 12 s. One provider failing never affects the others. A failed page is
asked for again the next time you scroll on, or when you press **Try again**. The page stops asking on its own when the
only providers with more to give are failed ones, so a provider that is down isn't hammered.

**Start-up.** yt-dlp takes a second or more to import. The app imports it in the background as soon as it starts
(`main._ready_to_search`), so the first search of the day doesn't pay for it.

### Providers and their limits

| Provider | Used on | How it pages | Page | Limits and notes |
|---|---|---|---|---|
| Your library | Watch, Read | SQL `LIKE` over title, channel and site, with offset | 12 | Instant. Excludes dismissed and archived items. |
| YouTube | Watch | yt-dlp flat search (`ytsearchN`) with `playliststart`/`playlistend` | 18 | No API key or quota, but YouTube's search pages are sequential: page *n* makes yt-dlp walk past the *n − 1* pages before it, so later pages take longer (~1.5–3 s for the first). YouTube can ask clients to slow down; the error then shows on the provider chip. |
| YouTube playlists | Watch | yt-dlp flat search with YouTube's *playlists* filter (`sp=EgIQAw%3D%3D`), `playliststart`/`playlistend` | 12 | Same limits as YouTube. A pasted playlist link (`list=…`), or a bare playlist id, opens that playlist instead. Playlists aren't measured: the page shows them between the videos (one in every six, from the third) with an *All / Videos / Playlists* filter, and each opens on `/watch/playlist/{id}`. |
| News | Read | Bing News RSS, `first=` offset | 10 | No key. The RSS answers with about 10 items, and its order is Bing's. Articles are downloaded and measured one by one; paywalled ones stay as `failed`, linking to their site. |
| Wikipedia | Read | MediaWiki API `generator=search`, `gsroffset` | 10 | Requires a descriptive User-Agent (`WIKI_AGENT`, naming the kind of client and nothing about you); generic ones are refused. Offsets stop at 10,000. Chinese uses the right script variant. |
| Apple Podcasts directory | Listen → Shows | none: `limit` only | 20 shown | Searched per country of the language, in parallel. With nothing typed, the learner search is mixed with 4 topics a day for native speakers (news, history, science, talk, comedy, stories). Answers are kept for 10 minutes (typed) or 6 hours (browsing). Apple limits requests per minute, which is why only a few topics are asked each day. |

## 2. Infinite scroll

Every list uses `lib/useInfiniteList.ts` and `components/ListFooter.tsx`:

- The next page loads when the end of the list comes within ~1.5 screens. This works through an IntersectionObserver,
  backed up by a scroll listener, and is re-armed when items arrive.
- **One request at a time.** The hook keeps its own in-flight flag and calls TanStack's `fetchNextPage` with
  `cancelRefetch: false`, so a burst of scroll events, or a render before the answer comes back, sends nothing more.
  For search, the server ignores `/more` for a provider that is already fetching.
- **No duplicates.** Suggestion pages are flattened by item id. Search results are deduplicated on the server by key.
- **A failed page keeps what's loaded**, shows *Couldn't load more* with **Try again**, and stops automatic retries
  until you press it.
- **End of list**: Watch and Read offer *Find more now* (a background search); Listen says these are all the episodes
  of the shows you follow; search says that is everything found.
- **Stable scroll position.** Pages are only ever appended below. `lib/stableOrder.ts` keeps items already shown in
  place when the server re-ranks, and new finds join at the end.

## 3. Variety in the suggestion lists

Sorted by score alone, the German Watch list on a real library put 24 of 24 first-screen places to one learner
channel. There were 1,875 learner videos for every 144 native ones, and learner videos score a little higher at an
early level. The list is now built differently (`recommend.compose`, `ranker.diversify(balance=True, whole=True)`,
`services/variety.py`):

- **Labels.** Each item is labelled `learner` or `native`, plus a `format` (news, documentary, interview, vlog,
  lesson, talk …), from its title, channel, site and how it was found. Channels listed by the Comprehensible Input
  Wiki, feeds marked `learner: true` in `config/sources.yaml`, and titles written in English (none of the languages
  taught is English) count as learner content.
- **Place by place.** As before, each place goes to the best item after penalties for resembling the last few. Four
  rules are added:
  - Learner and native content each get a bonus while they hold less than their share of the last 10 places. The
    native share is learned from how readily you take to each kind (30%–80%, half and half until it's known:
    [RECOMMENDATION.md](RECOMMENDATION.md#3-will-you-enjoy-it-taste)).
  - One channel or site gets at most 2 of any 8 neighbouring places while others are waiting. When nothing else is
    left, this cap gives way, so nothing is held back.
  - **Channel fatigue.** Within a screenful (24 places), each item already placed from a channel or site costs its
    next one 0.4 in log-score (×0.67). The 2-in-8 cap alone still let the best channel take 2 of every 8 places, all
    the way down.
  - **Channel heads.** Each place's shortlist holds the next items in score order, the best few of each audience,
    and also the best waiting item of each of the 10 channels or sites whose best waiting item is best (a heap, kept
    up to date as items are placed). A channel scored below a long run of close fits from a few others still
    competes for the first screen.
- **Reach, not filtering.** Items outside your band are not dropped. The 6th place, then every 8th, goes to one of
  them, best first: two challenges above your level for each easy one, each from a channel not already among the
  last 24 places when one of the next 12 is. Their cards say **Challenge** or **Easy practice**, and the Easy / Just
  right / Hard filter shows them on their own.
- **Every item exactly once.** The list is a reordering of the candidates, nothing more. A test builds random mixes
  and checks this.
- **Discovery looks wider too.** Each language has `native_searches` and `native_topics` in `config/sources.yaml`:
  of every 3 template searches, 1 is for learner content and 2 for native content, on rotating topics. AI-written
  searches are asked to favour native content and to include one untried topic. Up to half of each search's
  candidates may come from channels not known yet. Several native news and science feeds were added for German and
  Spanish.
- **Personalisation without overfitting.** Taste still multiplies each item's score. Exploring places, from the 3rd
  and then every 4th to 8th (as often as new channels tend to work out for you), still go to items the model is
  unsure about, and the best 4 of those compete wherever they are in the list. The balance, owner and fatigue rules
  apply after taste, so a strong liking for one channel brings it up often without letting it take over the list.
- **Discovery follows what you finish.** Half of each run's native searches lean toward the formats you finish, and
  feeds from sites you read get a bigger share of new articles ([RECOMMENDATION.md](RECOMMENDATION.md#discovery-follows-you-too)).

## 4. Measurements

Measured on this laptop against a copy of a real library (German, 2,055 video candidates), comparing `main` (before)
with this change (after). Network times vary by a second or two between runs.

| | Before | After |
|---|---|---|
| Search: POST answers | 2.6–6.3 s (waited for YouTube) | 0.02 s |
| Search: first result on screen | 11.6–29.2 s (each result shown only once it and every one above it were measured) | 1.8–1.9 s (YouTube); library matches at once |
| Search: all 18 results checked | 38–60 s | 30–44 s |
| Search: results shown | only measured, in-language ones | all, each marked |
| Requests per scroll burst (8 events) | n/a (no paging in search) | 1 `/more` |
| Watch feed, 6 pages scrolled | n/a | 5 page requests, 0 repeated cards, visible card moved 0 px |
| Ranking German Watch (2,055 items) | 0.71 s | 0.93 s |
| German Watch, first 24: channels / most from one / native | 1 / 24 / 0 | 14 / 6 / 11 |
| Spanish Watch, first 24: channels / most from one | 3 / 11 | 6 / 6 |

Later, with channel fatigue and channel heads (German Watch, 2,068 items, learned taste), against the version above:

| | Before | After |
|---|---|---|
| first 24: channels / most from one | 11 / 6 | 18 / 3 |
| first 60: channels / most from one | 15 / 15 | 33 / 6 |
| exploring places in the first 60 | 1 | 11 |
| ranking time | 0.93 s | 0.97 s |

`uv run --project backend lingo feed --lang de --shelf watch --json` prints a shelf's list with these counts.

The scripts behind these numbers lived outside the repository. The behaviour they check is covered by the tests:
`backend/tests/test_search.py` (progressive results, failure isolation, deduplication, paging without repeats, no
duplicate requests, newest search measured first, nothing left out) and `backend/tests/test_variety.py` (the learner
and native mix, owner cap, challenges present, every item exactly once, discovery searches).

## Where to look in the code

| Piece | File |
|---|---|
| search pipeline, providers, measuring queue, rank | `backend/app/services/search.py`, `backend/app/api/search.py` |
| labels, reach placement | `backend/app/services/variety.py` |
| list building (balance, owner cap, fatigue, channel heads, exploring) | `backend/app/services/ranker.py` (`diversify`, `_place`) |
| composing each shelf, Today | `backend/app/services/recommend.py` (`compose`, `_build_up_next`) |
| discovery searches | `backend/app/services/discover.py`, `config/sources.yaml`, `backend/app/ai/prompts/query_gen.md` |
| podcast directory | `backend/app/services/podcasts.py` (`search`) |
| search page | `frontend/src/components/ContentSearch.tsx` |
| playlists: reading, saving to Watch later, the level check of the next videos | `backend/app/ingest/youtube.py` (`search_playlists`, `playlist`), `backend/app/services/playlists.py`, `backend/app/jobs/playlists.py`, `frontend/src/pages/PlaylistPage.tsx`, `frontend/src/components/Playlists.tsx` |
| shared infinite scroll | `frontend/src/lib/useInfiniteList.ts`, `frontend/src/components/ListFooter.tsx` |
