import { PageHeader } from "../components/PageHeader";
import { Link, useLocation } from "@tanstack/react-router";
import { useEffect, useMemo, useState, type ReactNode } from "react";

import { BANDS } from "../components/cards";
import { cx } from "../components/ui";

/** One help topic. `keywords` widen what the search box finds. */
interface Topic {
  id: string;
  title: string;
  summary: string;
  keywords: string;
  body: ReactNode;
}

export function HelpPage() {
  const [query, setQuery] = useState("");
  const hash = useLocation({ select: (l) => l.hash });
  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () => (q ? TOPICS.filter((t) => `${t.title} ${t.summary} ${t.keywords}`.toLowerCase().includes(q)) : TOPICS),
    [q],
  );

  // Links like /help#phone open at that topic.
  useEffect(() => {
    if (!hash) return;
    const timer = window.setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    return () => window.clearTimeout(timer);
  }, [hash]);

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={"Help"} intro={<>Lingo OS helps you learn a language by watching, listening to and reading things you enjoy, at the right level. It
            picks what to do next, makes every word clickable, counts your time, and gets better at choosing for you the more
            you use it. Everything stays on this computer.</>} />
      <div className="flex flex-col gap-4 px-1 phone:px-0">
        <label className="flex max-w-xl items-center gap-2 rounded-2xl border border-white/12 bg-black/25 px-4">
          <span aria-hidden="true" className="text-ink-3">
            ⌕
          </span>
          <span className="sr-only">Search help</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search help: suggestions, like, level, phone…"
            className="min-h-12 w-full bg-transparent text-sm text-ink outline-none placeholder:text-ink-3"
          />
        </label>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[230px_minmax(0,1fr)]">
        <nav aria-label="Help topics" className="lg:sticky lg:top-4 lg:self-start">
          <ul className="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {TOPICS.map((t) => (
              <li key={t.id} className="shrink-0">
                <a
                  href={`#${t.id}`}
                  className={cx(
                    "block rounded-xl px-3 py-2 text-sm transition hover:bg-white/8 hover:text-ink",
                    hash === t.id ? "bg-white/10 font-semibold text-ink" : "text-ink-2",
                    !shown.includes(t) && "opacity-40",
                  )}
                >
                  {t.title}
                </a>
              </li>
            ))}
          </ul>
        </nav>

        <div className="flex min-w-0 flex-col gap-4">
          {shown.length === 0 && (
            <p className="rounded-2xl border border-white/10 bg-white/[0.04] p-5 text-sm text-ink-2">
              Nothing in the help matches “{query}”. Try a shorter word, such as “phone”, “level” or “time”.
            </p>
          )}
          {shown.map((t) => (
            <section
              key={t.id}
              id={t.id}
              aria-labelledby={`h-${t.id}`}
              className="scroll-mt-4 rounded-[20px] border border-white/10 bg-white/[0.04] p-5 md:p-7"
            >
              <h2 id={`h-${t.id}`} className="text-xl font-bold tracking-tight md:text-2xl">
                {t.title}
              </h2>
              <p className="mt-1 text-sm text-ink-3">{t.summary}</p>
              <div className="help-body mt-4 flex flex-col gap-3 text-[15px] leading-relaxed text-ink-2">{t.body}</div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- building blocks

function Steps({ children }: { children: ReactNode[] }) {
  return (
    <ol className="flex flex-col gap-2.5">
      {children.map((step, n) => (
        <li key={n} className="flex gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-accent/20 text-xs font-bold text-accent"
          >
            {n + 1}
          </span>
          <div className="min-w-0 flex-1">{step}</div>
        </li>
      ))}
    </ol>
  );
}

function Tip({ children, tone = "accent" }: { children: ReactNode; tone?: "accent" | "warn" }) {
  return (
    <div
      className={cx(
        "rounded-xl border px-4 py-3 text-sm",
        tone === "accent" ? "border-accent/25 bg-accent/[0.07] text-ink" : "border-orange-300/25 bg-orange-400/[0.08] text-ink",
      )}
    >
      {children}
    </div>
  );
}

function H3({ children }: { children: ReactNode }) {
  return <h3 className="mt-3 text-base font-semibold text-ink">{children}</h3>;
}

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded-md border border-white/20 bg-white/8 px-1.5 py-0.5 font-sans text-xs font-semibold text-ink">{children}</kbd>;
}

function Code({ children }: { children: ReactNode }) {
  return <code className="rounded bg-black/40 px-1.5 py-0.5 text-[13px] text-ink">{children}</code>;
}

function Go({ to, hash, children }: { to: "/" | "/watch" | "/listen" | "/read" | "/downloads" | "/manga" | "/speak" | "/words" | "/grammar" | "/settings" | "/reports" | "/connect"; hash?: string; children: ReactNode }) {
  return (
    <Link to={to} hash={hash} className="font-semibold text-accent hover:underline">
      {children}
    </Link>
  );
}

function Faq({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="group rounded-xl border border-white/10 bg-black/20 px-4 py-3 open:bg-black/30">
      <summary className="cursor-pointer list-none font-semibold text-ink marker:hidden">
        <span className="mr-2 inline-block text-accent transition group-open:rotate-90">›</span>
        {q}
      </summary>
      <div className="mt-2 flex flex-col gap-2 pl-5 text-sm">{children}</div>
    </details>
  );
}

/** A worked example, set apart from the explanation around it. */
function Example({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-xl border border-white/10 bg-black/25 px-4 py-3 text-sm">
      <p className="mb-1 text-xs font-semibold tracking-wide text-accent uppercase">Example</p>
      <p>{children}</p>
    </div>
  );
}

const STRENGTH = {
  "strong-for": { label: "Strongly: more like this", tone: "bg-emerald-400/20 text-good", bar: 4 },
  for: { label: "More like this", tone: "bg-emerald-400/14 text-good", bar: 3 },
  "some-for": { label: "A little: more like this", tone: "bg-emerald-400/8 text-good", bar: 1 },
  "some-against": { label: "A little: less like this", tone: "bg-rose-400/10 text-rose-200", bar: 1 },
  "strong-against": { label: "Strongly: less like this", tone: "bg-rose-400/20 text-rose-200", bar: 4 },
} as const;

/** What you do, and how much it moves your suggestions toward or away from things like it. */
function Signals({ rows }: { rows: [string, keyof typeof STRENGTH][] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {rows.map(([what, strength]) => {
        const s = STRENGTH[strength];
        return (
          <li key={what} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl bg-black/20 px-3 py-2 text-sm">
            <span className="text-ink">{what}</span>
            <span className={cx("inline-flex items-center gap-2 rounded-full px-2.5 py-0.5 text-xs font-semibold", s.tone)}>
              <span aria-hidden="true" className="flex gap-0.5">
                {[1, 2, 3, 4].map((n) => (
                  <span key={n} className={cx("h-2 w-1.5 rounded-sm", n <= s.bar ? "bg-current" : "bg-current opacity-20")} />
                ))}
              </span>
              {s.label}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Bullets({ children }: { children: ReactNode[] }) {
  return (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 marker:text-ink-3">
      {children.map((c, n) => (
        <li key={n}>{c}</li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- topics

const TOPICS: Topic[] = [
  {
    id: "how",
    title: "How Lingo OS works",
    summary: "The idea in one minute, and what a day with the app looks like.",
    keywords: "overview idea how it works basics introduction comprehensible input known words percent learn",
    body: (
      <>
        <p>
          You pick up a language best from things you <strong className="text-ink">mostly understand</strong>, with a few new words
          in them. Too easy and there's nothing to learn; too hard and you give up. Lingo OS finds the things in between, about
          subjects you enjoy, and keeps finding more as you improve.
        </p>
        <H3>How it knows what you understand</H3>
        <p>
          The app keeps track of the words you know: from the words you mark as you go, and from everything you've watched, read
          and listened to comfortably. Every video, podcast episode and article is checked word by word against that list.
        </p>
        <Example>
          A 10-minute video contains 1,000 words, and you know 930 of them: it's <strong>93% known</strong>. You'll follow what's
          going on, and the 70 words you don't know are new words you can work out from the story, many of them heard more than
          once. That's <em>Just right</em>. A cartoon at 99% would be relaxing but teach you little; the news at 80% would be a
          struggle.
        </Example>
        <H3>A day with the app</H3>
        <Steps>
          {[
            <>
              <strong className="text-ink">Open Today.</strong> The big card is the best thing for you right now, and more picks
              wait below it.
            </>,
            <>
              <strong className="text-ink">Watch, listen or read.</strong> Click any word you don't know: its meaning appears on
              the side. Mark it <em>Learning</em> or <em>Known</em>.
            </>,
            <>
              <strong className="text-ink">Say what you thought</strong>, if you like: a thumbs up or down at the top of the page,
              and how hard it was when you finish.
            </>,
            <>
              <strong className="text-ink">That's it.</strong> Your time is counted on its own, and everything you do teaches the
              app what you know, how hard is right for you and what you enjoy. Tomorrow's suggestions are a little better.
            </>,
          ]}
        </Steps>
        <Tip>
          There are no flashcards. Words you're learning come back inside new videos and articles, right around when you'd start
          to forget them. Meeting a word again in a real sentence is what makes it stick.
        </Tip>
      </>
    ),
  },
  {
    id: "start",
    title: "Getting started",
    summary: "Five minutes to a useful setup.",
    keywords: "begin first setup import tracker csv quick start",
    body: (
      <>
        <Steps>
          {[
            <>
              <strong className="text-ink">Pick a language</strong> with the buttons at the top (add more with <strong>+</strong>).
              Everything (suggestions, words, time, level) is kept separately for each language, and the colours change with it.
            </>,
            <>
              <strong className="text-ink">Say where you are</strong>: a new language asks for your level once. After that the app
              works it out from what you watch and read, so you never have to update it.
            </>,
            <>
              <strong className="text-ink">Bring in your history</strong> (optional): <Go to="/settings">Settings</Go> → Immersion
              Tracker → Import. Your past hours count, and videos you've already watched are never suggested.
            </>,
            <>
              <strong className="text-ink">Open Today</strong> and press the big card. New suggestions keep arriving in the
              background, so the lists fill up within a few minutes.
            </>,
            <>
              <strong className="text-ink">Click any word you don't know</strong> while watching or reading, and mark it as{" "}
              <em>Learning</em> or <em>Known</em>. That's how the app learns what you know.
            </>,
          ]}
        </Steps>
        <Tip>
          The app runs on this computer. Start it with <Code>npm run dev</Code> (or <Code>npm run start</Code>) in the project folder
          and keep that window open while you use it.
        </Tip>
      </>
    ),
  },
  {
    id: "languages",
    title: "Languages",
    summary: "Add, switch and remove the languages you learn.",
    keywords: "language add remove switch french italian romanian portuguese russian korean chinese mandarin hindi bengali arabic variety download dictionary",
    body: (
      <>
        <p>
          Lingo OS teaches Mandarin Chinese, Hindi, Spanish, Arabic, French, Bengali, Portuguese, Russian, German, Japanese, Korean,
          Italian and Romanian. <Go to="/settings">Settings</Go> → Languages lists them by number of speakers.
        </p>
        <Steps>
          {[
            <>
              Press <em>+ Add a language</em> (or the <strong>+</strong> next to the language buttons), pick one and its variety
              (Brazilian or European Portuguese, Mainland or Taiwan Chinese, …). The variety sets the voices and where videos and
              articles come from.
            </>,
            <>
              The app downloads what the language needs once, in the background: a dictionary, and a helper that recognises each
              word in all its forms (10 to 70 MB together). The language appears as soon as it's ready, and the first suggestions
              arrive a few minutes later.
            </>,
            <>
              <em>Remove</em> hides a language. Your words, time and history in it are kept: add it again and everything is back.
            </>,
          ]}
        </Steps>
        <Tip>
          Words are looked up by their dictionary form, so different forms of one word count as one: Korean 먹었어요 is looked up as
          먹다, Arabic والناس as ناس. Mandarin words show their pinyin, and Arabic reads right to left.
        </Tip>
      </>
    ),
  },
  {
    id: "today",
    title: "The Today page",
    summary: "Your home page: what to do next, and how you're doing.",
    keywords: "home dashboard up next featured goal streak hours progress why this",
    body: (
      <>
        <Bullets>
          {[
            <>
              <strong className="text-ink">The big card</strong> is the single best pick for you right now: a video, an episode or
              something to read. <em>Watch now</em> / <em>Read now</em> opens it, <em>Not interested</em> hides it for good, and{" "}
              <em>Why this?</em> explains in words why it was chosen.
            </>,
            <>
              <strong className="text-ink">Also up next</strong> lists more picks, mixing videos, podcasts and reading in the same
              proportions as the time you spend on each (a kind you haven't tried still gets a place), and never more than two from
              one channel.
            </>,
            <>
              <strong className="text-ink">Videos for you</strong> and <strong className="text-ink">Articles &amp; books for you</strong>{" "}
              are rows you can scroll sideways. <em>See all</em> opens the full, endless list on Watch or Read.
            </>,
            <>
              <strong className="text-ink">The pills at the top</strong> show today's minutes against your daily goal, your total
              hours, and your level.
            </>,
            <>
              <strong className="text-ink">Your progress</strong> (further down): the last 7 days, your level, what your
              suggestions have learned about you, the weekly report, recent sessions, all your languages and monthly hours. When
              words you're learning move up on their own, <em>Words you've got</em> lists them above the suggestions.
            </>,
          ]}
        </Bullets>
      </>
    ),
  },
  {
    id: "suggestions",
    title: "How suggestions work",
    summary: "Why you see what you see, in plain words, with examples.",
    keywords: "recommend recommendation i+1 level band known percent coverage taste learn preferences estimated channels up next related series exploring challenge native learners variety why this background search find new content sources youtube",
    body: (
      <>
        <p>
          Every suggestion answers one question: <em>of everything you could watch, read or listen to next, what will you
          understand, enjoy and learn the most from?</em> The app asks three smaller questions about each thing, then mixes the
          list so it never gets repetitive.
        </p>

        <H3>1. Can you follow it?</H3>
        <p>
          The <strong className="text-ink">% known</strong> on a card is how much of it you should understand. Each card also gets
          a label:
        </p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {Object.entries(BANDS).map(([key, band]) => (
            <li key={key} className="flex items-start gap-2.5 rounded-xl bg-black/20 px-3 py-2.5 text-sm">
              <span className={cx("mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold", band.tone)}>{band.label}</span>
              <span>{band.hint}</span>
            </li>
          ))}
        </ul>
        <p>
          What counts as <em>Just right</em> is personal. It starts where research on language learning puts it (roughly 90 to 98%
          known) and then moves with your difficulty ratings: rate a few things "too easy" and harder ones come up. Listening and
          reading are tuned separately, because the same words are harder to catch by ear than on a page. Something slightly too
          easy is treated as better than something slightly too hard.
        </p>
        <p>
          Not everything has been checked word by word yet. Until it is, a video's level is guessed from the same channel's other
          videos (or a podcast's from the show's other episodes), and its card says <strong>≈ estimated</strong>. The most promising
          ones are checked in the background, and anything you open is checked straight away.
        </p>

        <H3>2. Will you enjoy it?</H3>
        <p>
          The app pays attention to what you do, the way a video site does. Finishing something, coming back to it or giving it a
          thumbs up counts in its favour; leaving after a few seconds, a thumbs down or <em>Not interested</em> counts against
          it. From that it learns which <strong className="text-ink">channels, sites and shows</strong> you like, which{" "}
          <strong className="text-ink">topics</strong>, which <strong className="text-ink">formats</strong> (documentaries,
          interviews, vlogs, news, lessons …) and what <strong className="text-ink">length</strong> you usually finish.
        </p>
        <Example>
          You finish three cooking videos from one channel and leave a football match after 20 seconds. Soon you see more from
          that channel, more cooking from other channels too, and less football. Each interest is kept on its own, so if you also
          love history documentaries, you get cooking <em>and</em> history, not a blend of the two.
        </Example>
        <p>
          What you've done lately counts most, so a new interest shows up within days, and old habits fade over a few months. The
          small line on each card says why it was picked: <em>"you often watch …"</em>, <em>"because you watched …"</em>,{" "}
          <em>"a kind you enjoy"</em>. A copy of something you've already watched, re-uploaded by another channel, sinks far
          down the list.
        </p>

        <H3>3. Will it teach you something useful?</H3>
        <Bullets>
          {[
            <>
              <strong className="text-ink">New words you're ready for.</strong> Common words you don't know yet are worth more than
              rare ones, and a word that comes up several times is easier to pick up. A video that says <em>Bahnhof</em> five times
              teaches it; one rare word said once probably won't stick.
            </>,
            <>
              <strong className="text-ink">Words you're starting to forget.</strong> Words you're learning are brought back just as
              they begin to fade. You marked <em>Spiegel</em> as Learning two weeks ago and haven't met it since: a good video that
              uses it moves up.
            </>,
            <>
              <strong className="text-ink">Not too fast.</strong> A video spoken much faster than the ones you usually finish counts
              as harder than its words alone say.
            </>,
            <>
              <strong className="text-ink">Carrying on.</strong> The next episode of a series you're following moves up. What you've
              started and not finished waits in its own row on Today, <em>Continue</em>.
            </>,
          ]}
        </Bullets>

        <H3>Putting it together: an example</H3>
        <p>Three videos are waiting, and your "just right" for listening is about 93% known:</p>
        <ul className="grid gap-2 md:grid-cols-3">
          {[
            ["Video A", "Comes first", "93% known, from a channel you like, with useful new words, and it brings back three words you were starting to forget."],
            ["Video B", "Further down", "98% known, from your favourite channel. Fun, but you'd learn almost nothing new."],
            ["Video C", "Further down still", "86% known and packed with new words. You'd learn a lot, but you'd struggle to follow it."],
          ].map(([name, place, text]) => (
            <li key={name} className="rounded-xl bg-black/20 px-3.5 py-3 text-sm">
              <p className="font-semibold text-ink">
                {name} <span className="font-normal text-ink-3">· {place}</span>
              </p>
              <p className="mt-1">{text}</p>
            </li>
          ))}
        </ul>
        <p>
          If you watch C anyway and rate it <em>Comfortable</em>, your "just right" moves a little toward harder, and next time
          videos like C rank higher. Press <strong>Why this?</strong> under Today's top pick to see this reasoning for a real
          suggestion.
        </p>

        <H3>Mixing it up</H3>
        <p>Sorted by score alone, the list would be ten videos from one channel about one topic. So the list is built place by place:</p>
        <Bullets>
          {[
            "One channel or site gets at most 2 of any 8 places in a row, and each video it already has on the screen makes the next one a little less likely. Even your favourite channel shares the screen with many others.",
            "Things made for learners (lessons, slow and clear videos) are mixed with things made for native speakers (documentaries, interviews, vlogs, the news). It starts half and half, then leans toward whichever you take to, but never all one kind. Each card says which it is.",
            <>
              Every few places there's <em>something new to try</em>: a channel you've never watched, or something whose level is
              only estimated. More of these if new things usually work out for you, fewer if they rarely do.
            </>,
            <>
              A few things above your level are placed on purpose, marked <strong>Challenge</strong>, and now and then something easy
              (<strong>Easy practice</strong>). The level filter (Easy · Just right · Hard) shows any of them on their own.
            </>,
            "Subjects and kinds of content follow how you spend your time, and none fills the list. A series or a daily news show takes one place, not ten.",
            "On Today, when little of your daily goal is left, things that fit the time left come first.",
          ]}
        </Bullets>

        <H3>What is never suggested</H3>
        <Bullets>
          {[
            "Anything you've watched, read or heard, even just a minute of it, in the app or in your Immersion Tracker history. Other copies of it are caught too, by title and by what is said in them.",
            "Anything you've marked as already watched, heard or read.",
            <>
              Anything you gave a thumbs down, or marked <em>Not interested</em> (the × on a card; on a phone, under ⋮).
            </>,
            <>
              Channels, subjects and kinds of content you set to <strong>Never</strong> in <Go to="/settings">Settings</Go> → Your
              interests.
            </>,
          ]}
        </Bullets>

        <H3>Up next</H3>
        <p>
          Beside a video or podcast episode, and at the end of a text, <strong>Up next</strong> suggests what to go on with: the
          next one in its series first, then more from the same channel, show or site, then things on a similar topic (now and
          then a podcast episode or an article on the same subject). Each is chosen for your level and taste like every other
          suggestion.
        </p>

        <H3>Where new things come from</H3>
        <p>
          The app keeps looking for new things in the background, so the lists don't run dry: whole YouTube channels (the ones in
          the Comprehensible Input Wiki, the ones you watch, and new ones whose videos turn out to be at your level), news and
          learner websites, and new episodes of the podcasts you follow. It searches when a list runs low or you scroll to its
          end, and leans toward the kinds of thing you finish while still trying new topics. Sites whose articles suit you get
          more of the reading; sites that keep turning out too hard get less. New finds appear as they arrive, and a badge{" "}
          <span className="rounded-lg bg-accent/14 px-2 py-0.5 text-xs font-semibold text-accent">Finding new content</span> shows in
          the top bar while it works. YouTube is asked at most every 45 minutes, and if it asks the app to slow down, the app
          waits (an hour at first, up to 12 hours if it keeps asking).
        </p>

        <H3>It keeps learning</H3>
        <p>
          Once a day the app checks which suggestions you actually opened and finished, and adjusts how much each of the reasons
          above counts for you. If you always go for videos that bring back your words and skip the ones packed with new words,
          bringing words back starts to count for more. A handful of clicks only nudges it; it takes many to change it a lot.
          The card <em>What your suggestions learned</em> on Today shows what it has picked up so far. Your history
          stays on your own devices.
        </p>
        <p>
          You don't have to wait for it to learn: <Go to="/settings">Settings</Go> → <strong>Your interests</strong> lets you ask for
          more or less of a subject or kind of content, or never, and choose between familiar and surprising suggestions. It counts
          at once.
        </p>
        <Tip>
          Want more right now? Scroll to the end of the list on Watch or Read and press <strong>Find more now</strong>. To turn the
          automatic search off, or to choose channels: <Go to="/settings">Settings</Go> → New content.
        </Tip>
        <H3>It finds new sources by itself</H3>
        <p>
          New videos, articles and podcasts come from all over the web, not from a fixed list. Every search also looks at what came
          out in the last days: YouTube's newest uploads about your subjects, the day's news on any site, Wikipedia's most-read
          pages, and new podcast episodes. A site that comes up this way, or that an article you liked links to, is tried out: it
          stays if its articles suit you, and goes if they don't or if you put away three of them without opening any. Tabloids are
          left out. What came out this week gets regular places near the top of your lists, as long as it fits you. So something that starts tomorrow can turn up without an update
          of the app. Below B2, about half the new articles come from sites made for learners, such as short illustrated stories.
        </p>
        <Tip>
          The sites it found are under <Go to="/settings">Settings</Go> → New content → Sites with articles, marked{" "}
          <em>found by the app</em>. Switch off any you don't want.
        </Tip>
      </>
    ),
  },
  {
    id: "feedback",
    title: "Telling the app what you think",
    summary: "Thumbs up and down, Not interested, Already watched, how hard it was: what each one does.",
    keywords: "like dislike thumbs up down thumb not interested dismiss hide more less rating difficulty very easy hard already watched read completed undo taste",
    body: (
      <>
        <p>
          You never have to rate anything: the app learns from what you watch, read and finish. But when you have an opinion,
          telling it makes your suggestions better faster.
        </p>
        <H3>Thumbs up, thumbs down</H3>
        <p>
          At the top of every video, podcast episode and article there's a <strong className="text-ink">👍</strong> and a{" "}
          <strong className="text-ink">👎</strong>.
        </p>
        <Bullets>
          {[
            <>
              <strong className="text-ink">Thumbs up: more like this.</strong> Its channel, site or show, its topic and its format
              count as things you love, as strongly as anything can, even if you only watched a minute of it.
            </>,
            <>
              <strong className="text-ink">Thumbs down: less like this.</strong> It's never suggested again, and its channel, topic
              and format count against, as strongly as anything can. If you'd already watched it, it stays in your history.
            </>,
          ]}
        </Bullets>
        <Example>
          Two minutes into a cooking vlog you press 👍: more cooking and more of that channel come up, straight away. You press 👎
          on a loud prank video: it's gone, and prank videos and that channel come up less from now on.
        </Example>
        <p>
          Press the same thumb again to take it back, or <strong>Undo</strong> in the message that appears. Changed your mind?
          Press the other thumb.
        </p>
        <H3>Everything that teaches your taste</H3>
        <p>From the strongest "more of this" to the strongest "less of this":</p>
        <Signals
          rows={[
            ["👍 Thumbs up", "strong-for"],
            ["Watched it and came back to it later", "strong-for"],
            ["Watched or read most of it", "for"],
            ["Watched a third of it, or read a quarter", "some-for"],
            ["Marked as already watched or read, without doing it here", "some-for"],
            ["Opened it and left almost at once", "some-against"],
            ["Scrolled past its card again and again", "some-against"],
            ["× Not interested, without saying why", "some-against"],
            ["👎 Thumbs down", "strong-against"],
          ]}
        />
        <H3>The other buttons</H3>
        <Bullets>
          {[
            <>
              <strong className="text-ink">× Not interested</strong> (on a card, before you open it; on a phone, under ⋮): hides it for good. Press{" "}
              <strong className="text-ink">Why?</strong> in the message that follows to stop the whole channel, see less of its subject
              or kind, or say it looked too hard or too easy.
            </>,
            <>
              <strong className="text-ink">✓ Already watched / Already read</strong> on a card, or{" "}
              <strong className="text-ink">Mark as completed / Mark as read</strong> on its page: it leaves your suggestions and
              joins your history. The message that confirms it has an <strong>Undo</strong> and asks <em>How hard was it?</em>.{" "}
              <strong>Not watched yet</strong> on the Watched tab brings a video back.
            </>,
            <>
              <strong className="text-ink">How hard was it?</strong> (Very easy · Easy · Comfortable · Hard · Very hard, under every
              video and at the end of every page you read): this changes <em>how hard</em> your suggestions are, not what they're
              about. Each rating moves your "just right" level right away, separately for listening and reading: Easy brings
              harder suggestions and Very easy harder still, Hard and Very hard bring easier ones, and Comfortable means "about
              right", so suggestions centre on things like it. Rating a few
              things you've already watched (Watch → Watched) is the quickest way to tune it. Click a rating again to remove it.
            </>,
          ]}
        </Bullets>
        <Tip>
          Likes, dislikes and the other buttons are saved on the device you press them on, and reach your other devices the
          next time they sync.
        </Tip>
      </>
    ),
  },
  {
    id: "watch",
    title: "Watch",
    summary: "Videos with a clickable transcript.",
    keywords: "video youtube player transcript subtitles captions add video local files media history watched shadow playlist favourites favorites watch later",
    body: (
      <>
        <p>
          <Go to="/watch">Watch</Go> opens on <strong className="text-ink">For you</strong>: videos at your level, best first. Scroll
          down and more load on their own. <strong className="text-ink">Watch later</strong> holds what you saved with the bookmark,{" "}
          <strong className="text-ink">Favourites</strong> the playlists you love, and <strong className="text-ink">Watched</strong>{" "}
          everything you've seen (including your tracker history), which is never mixed into suggestions.
        </p>
        <H3>In the player</H3>
        <Bullets>
          {[
            "The transcript scrolls with the video. Click a word: the video pauses and the word's meaning opens on the right.",
            "Click a line's time to play from there. Pause after each line (a button under the video) gives you time to read along.",
            <>
              <strong className="text-ink">Shadow this line</strong> sends the current line to Speak → Shadowing, so you can repeat it
              aloud.
            </>,
            <>
              At the top: <strong className="text-ink">👍 / 👎</strong> to say whether you like it (see{" "}
              <a href="#feedback" className="font-semibold text-accent hover:underline">Telling the app what you think</a>),
              the bookmark for Watch later, and <strong className="text-ink">Mark as completed</strong>.
            </>,
            "Watching time counts only while the video actually plays.",
          ]}
        </Bullets>
        <H3>Search YouTube</H3>
        <p>
          The search bar at the top of Watch searches YouTube and your own library at the same time, in the language you're
          learning. Each one's results show the moment it answers (your library in an instant, YouTube in a second or two), and
          a row under the search bar says how each is doing. Each result's level fills in a few seconds later: the app fetches
          its captions and measures them against what you know, so every result carries the same <em>% known</em> label as a
          suggestion. Scroll down and the next page loads on its own.
        </p>
        <p>
          Nothing found is left out. Results right for your level are marked <strong>★ Good pick</strong>, and{" "}
          <strong>Best for you</strong> puts them first; <strong>Search order</strong> keeps the order they came in. Videos
          without captions in your language, or in another language, stay where they are with a note (they can still be
          watched, but nothing in them is clickable). If YouTube doesn't answer, your library's results still show, and
          scrolling on (or <strong>Try again</strong>) asks it again. <strong>← Back to suggestions</strong> closes the search.
        </p>
        <H3>Whole playlists: Watch later and Favourites</H3>
        <p>
          The search finds whole YouTube playlists too (the <strong>Playlists</strong> chip shows only those), and pasting a
          playlist link opens it. On a playlist, the bookmark saves every video to <strong className="text-ink">Watch later</strong>,
          in order, and the heart keeps it in <strong className="text-ink">Favourites</strong>, a tab of its own on Watch. A
          playlist can be on both. Either way its videos open without the network, the player shows the next one, and the next
          videos' levels are checked for you. Taking it off one list leaves it on the other; taken off both, only the videos you
          never touched go.
        </p>
        <H3>Adding videos</H3>
        <p>
          <strong className="text-ink">+ Add a video</strong> takes a YouTube link. For your own files, put them in{" "}
          <Code>data\library\media\&lt;language&gt;\</Code> with a same-named <Code>.srt</Code> or <Code>.vtt</Code> subtitle file,
          then press <em>Scan the media folder</em>.
        </p>
      </>
    ),
  },
  {
    id: "podcasts",
    title: "Podcasts",
    summary: "Shows you follow, episodes picked for your level, and a player that keeps going.",
    keywords: "podcast podcasts listen listening audio episode show follow rss whisper transcription listen later listened",
    body: (
      <>
        <Steps>
          {[
            <>
              <strong className="text-ink">Follow a show or two</strong> on <Go to="/listen">Podcasts</Go>: pick from the podcasts for
              learners it lists, or paste a show's feed address.
            </>,
            <>
              <strong className="text-ink">Search</strong> at the top finds single episodes about any subject, and whole shows. Play an
              episode without following its show. Filter by date, length and level, as on Read.
            </>,
            <>
              <strong className="text-ink">For you</strong> then suggests episodes from the shows you follow, and new ones it finds every day, chosen like every
              other suggestion: right for your level, the next episode of a show you're working through, and new episodes first.
            </>,
            <>
              Press play: the episode keeps playing in a small player at the bottom while you use the rest of the app. Open it to
              see the transcript, where every word is clickable, and the 👍 / 👎 at the top.
            </>,
          ]}
        </Steps>
        <p>
          The other tabs: <strong className="text-ink">Listen later</strong> (episodes you saved), <strong className="text-ink">Shows</strong>{" "}
          (the shows you follow, checked for new episodes every 12 hours) and <strong className="text-ink">Listened</strong>.
          Listening time counts while an episode plays.
        </p>
        <p>
          Some shows publish a transcript with each episode. For the others, the app can make one on this computer with Whisper,
          a few episodes a day, in the order you're likely to play them: turn it on in <Go to="/settings">Settings</Go> →
          Transcription. Until an episode has a transcript, its level is estimated from the show's other episodes.
        </p>
      </>
    ),
  },
  {
    id: "read",
    title: "Read",
    summary: "Articles from the web, books, PDFs and your own texts.",
    keywords: "reading articles books epub pdf text paste web shelf reader pages",
    body: (
      <>
        <p>
          <Go to="/read">Read</Go> opens on <strong className="text-ink">For you</strong>: web articles found for your level, plus
          books on your shelf, best first, with an endless scroll. <strong className="text-ink">Read later</strong> holds what you
          saved, and <strong className="text-ink">Your shelf</strong> what you've added or opened.
        </p>
        <Bullets>
          {[
            <>
              <strong className="text-ink">+ Add something to read</strong>: an <Code>.epub</Code>, <Code>.pdf</Code> or{" "}
              <Code>.txt</Code> file (up to 80 MB), a link to a web article (its text is kept on this computer), or a pasted text.
            </>,
            <>
              <strong className="text-ink">Search the web</strong>: the search bar at the top of Read asks the news, the sites the app
              follows, Wikipedia, Wikisource and Wikivoyage, your shelf and the inside of your texts at once, and shows each one's
              results as they arrive. Type an English word and it's looked up in your language first.{" "}
              <Code>"an exact phrase"</Code>, <Code>-word</Code> to leave one out and <Code>site:example.org</Code> work too. Filter by
              date, length and level, or put the newest first. Each result
              is then downloaded and measured against what you know, so it gets a level label like a suggestion. Articles behind a
              paywall or a bot check can't be read here; they stay in the list, marked, and open on their own site.
            </>,
            "The reader shows one page at a time. Every word is clickable, and your place is remembered.",
            "Web articles keep their pictures: the lead picture on top, and the others where they were in the text.",
            <>
              At the top of the reader: <strong className="text-ink">👍 / 👎</strong> to say whether you like it, the bookmark for
              Read later, and <strong className="text-ink">Mark as read</strong>, which moves it to your history with a quick
              difficulty rating.
            </>,
            "Reading time counts while the page is open and you're active on it (it stops after a while without scrolling or clicking).",
            "Scanned PDFs without a text layer, and books with DRM, can't be opened.",
          ]}
        </Bullets>
      </>
    ),
  },
  {
    id: "downloads",
    title: "Downloads: use it offline",
    summary: "Save texts, episodes and transcripts to use with no connection.",
    keywords: "download downloads offline save no internet airplane flight transcript episode manga",
    body: (
      <>
        <p>
          Press <strong className="text-ink">Download</strong> on a text, a podcast episode or a manga volume, or{" "}
          <strong className="text-ink">Save transcript</strong> on a YouTube video, and it's kept to use with no connection:
          reading, listening and looking up the words in it all work offline. (A YouTube video itself still needs the internet;
          its saved transcript lets you read along.)
        </p>
        <p>
          <Go to="/downloads">Downloads</Go> lists everything saved and how much space it takes. Saved things are kept inside the
          browser or the phone app, not as files in a folder: remove them there.
        </p>
      </>
    ),
  },
  {
    id: "words",
    title: "Looking up words",
    summary: "Click a word, see what it means, and tell the app how well you know it.",
    keywords: "lookup dictionary meaning word status learning known ignore new colours colors highlight flashcards words page",
    body: (
      <>
        <p>Click any word in a transcript, text or manga bubble. The panel on the right shows its dictionary entry and lets you set a status:</p>
        <ul className="grid gap-2 sm:grid-cols-2">
          {[
            ["New", "bg-amber-300/20 text-amber-100 shadow-[inset_0_-2px_0_#f5b443]", "Highlighted in amber: you haven't marked it yet."],
            ["Learning", "bg-sky-400/25 text-sky-100", "Highlighted in blue: it will come back in suggestions and in tutor chats."],
            ["Familiar", "shadow-[inset_0_-1px_0_rgb(255_255_255/0.5)]", "Thinly underlined: you've met it often and probably know it."],
            ["Known", "", "Plain text. Ignore works the same for names and words you don't care about."],
          ].map(([name, style, text]) => (
            <li key={name} className="flex items-start gap-2.5 rounded-xl bg-black/20 px-3 py-2.5 text-sm">
              <span className={cx("shrink-0 rounded px-1 font-semibold text-ink", style)}>{name}</span>
              <span>{text}</span>
            </li>
          ))}
        </ul>
        <p>
          There are no flashcards. Words you're learning come back naturally: suggestions favour content that contains them, and the
          tutor uses them in conversation. <Go to="/words">Words</Go> lists every word you've met, with its status.
        </p>
        <H3>Words move up on their own</H3>
        <p>
          Once a day, the app looks at where you've met each word you're learning, in videos and articles you spent at least a
          minute on:
        </p>
        <Bullets>
          {[
            <>
              <strong className="text-ink">Learning → Familiar</strong>: met on at least 3 different days (4 times in all), and you
              haven't looked it up in the last 2 days.
            </>,
            <>
              <strong className="text-ink">Familiar → Known</strong>: met on 3 more days, spread over at least a week, and not
              looked up even once since it became familiar.
            </>,
            "A day you looked the word up doesn't count: that's a sign you didn't know it yet. Books and manga don't count, since the app can't tell which pages you read.",
          ]}
        </Bullets>
        <p>
          The card <em>Words you've got</em> on Today lists the latest moves. Disagree? <strong>Move back</strong> puts a word back
          where it was, and you can always change any word's status yourself in the word panel or on the Words page.
        </p>
        <p>
          With an AI key (see <a href="#ai" className="font-semibold text-accent hover:underline">AI explanations</a>), the panel also
          explains what the word means <em>in that sentence</em>, and can translate or break down the whole sentence.
        </p>
      </>
    ),
  },
  {
    id: "grammar",
    title: "Grammar",
    summary: "A reference for each language, with sentences you can hear and look up.",
    keywords: "grammar reference cases verbs conjugation tables tutor weak spots",
    body: (
      <>
        <p>
          <Go to="/grammar">Grammar</Go> has a reference for every language in the catalogue, from beginner to intermediate: numbered
          sections with tables, a short explanation and real example sentences with translations. Colours show the kind of topic:{" "}
          <span className="font-semibold text-sky-300">structure</span>, <span className="font-semibold text-amber-300">verb forms</span>{" "}
          and <span className="font-semibold text-rose-300">watch-out contrasts</span>, and each ends with a one-page summary.
        </p>
        <Bullets>
          {[
            "It shows the language you're learning now, and only that one: switch language at the top of the app to see another.",
            "Search (dative, ser, て form …) or filter by kind.",
            "The speaker button reads an example aloud; Aa makes its words clickable for lookups.",
            "Japanese examples show the reading in kana underneath.",
            "If the tutor noticed slips (for example 'dative after mit'), they're listed at the top with links to the sections that explain them.",
          ]}
        </Bullets>
      </>
    ),
  },
  {
    id: "manga",
    title: "Manga",
    summary: "Read manga with clickable speech bubbles.",
    keywords: "manga mokuro comics japanese ocr bubbles volume",
    body: (
      <>
        <Steps>
          {[
            <>
              Put a volume processed with <strong className="text-ink">mokuro</strong> (images plus its <Code>.mokuro</Code> file) in{" "}
              <Code>data\inbox\manga\</Code>.
            </>,
            <>
              Open <Go to="/manga">Manga</Go> and press <em>Scan</em>. The volume appears with the words you're likely to meet.
            </>,
            "In the viewer, hover a speech bubble to see its text; click a word to look it up. ← and → turn pages (right to left for Japanese).",
            "If the text recognition misread a bubble, fix it in place; your fix is kept.",
          ]}
        </Steps>
        <p className="text-sm text-ink-3">The app only links to Mokuro Bunko; it never downloads from it.</p>
      </>
    ),
  },
  {
    id: "speak",
    title: "Speak: tutor and shadowing",
    summary: "Practise speaking at your level.",
    keywords: "tutor conversation chat roleplay role-play grammar shadowing speaking microphone pronunciation topic",
    body: (
      <>
        <H3>Tutor</H3>
        <Bullets>
          {[
            "Just chat: a relaxed conversation that stays at your level and reuses words you're learning. Replies with too many unknown words are simplified automatically.",
            "Role-play: everyday scenes (ordering food, at the doctor's, and more).",
            "Talk about something you watched or read: choose from your last 10 videos and texts, most recent first.",
            "Grammar practice: works on the mistakes the tutor noticed in earlier conversations.",
            "Speak with the microphone button or type. After a conversation ends, a short review records what went well and what to work on.",
          ]}
        </Bullets>
        <H3>Shadowing</H3>
        <p>
          Pick a line (or use <em>Shadow this line</em> in the video player), listen, then record yourself saying it. The app compares
          what it heard with the line and shows the differences. Speaking time counts toward your day.
        </p>
        <p className="text-sm text-ink-3">The tutor needs an AI key; shadowing works without one.</p>
      </>
    ),
  },
  {
    id: "level",
    title: "Your level",
    summary: "Always shown as a range, because no estimate is exact.",
    keywords: "level estimate best guess range cefr jlpt hours comfortable rating change exam",
    body: (
      <>
        <p>
          You choose a level once, when you start a language. From then on the app keeps its own best guess, shown under{" "}
          <Go to="/settings" hash="start">Settings</Go> → Your level, and there is nothing to set: it moves as you do.
        </p>
        <Bullets>
          {[
            "It looks at the videos, episodes and texts you were comfortable with: the ones you finished, and most of all the ones you rated Very easy, Easy or Just right.",
            "What you do now counts more than what you did months ago, and it needs a few of them before it moves away from your starting level.",
            "Until then it goes on the level you chose (or an exam you passed) and the hours you've put in since.",
          ]}
        </Bullets>
        <p>
          It is always a range with how sure the app is, for example “A2 to B1, fairly sure”. It sets how hard your suggestions are; the
          weekly review nudges that a little at a time. If it looks wrong, rate a few things you've watched or read.
        </p>
      </>
    ),
  },
  {
    id: "time",
    title: "Time tracking",
    summary: "Your hours are counted automatically, and you can add offline time.",
    keywords: "time tracking hours minutes goal log offline manual immersion tracker import ctrl+l",
    body: (
      <>
        <Bullets>
          {[
            "Watching, listening, reading, manga, the tutor and shadowing are counted automatically, only while you're actually doing them.",
            <>
              Did something away from the app (a podcast, a book, a conversation)? Press <strong className="text-ink">Log time</strong> in
              the top bar, or <Kbd>Ctrl</Kbd> + <Kbd>L</Kbd>.
            </>,
            <>
              Daily goals per language: <Go to="/settings">Settings</Go> → Daily goals.
            </>,
            <>
              Immersion Tracker CSVs: <Go to="/settings">Settings</Go> → Immersion Tracker → Import. It's safe to run again whenever the
              tracker has new entries; nothing is counted twice.
            </>,
          ]}
        </Bullets>
      </>
    ),
  },
  {
    id: "weekly",
    title: "Weekly review",
    summary: "Once a week the app looks back and adjusts.",
    keywords: "weekly review report evolve calibration adjust difficulty",
    body: (
      <>
        <p>
          The review looks at your week (time, what you finished, what you dropped early, how often you looked words up) and
          adjusts your suggestions a little: harder if things were too easy, easier if you kept stopping or looking up lots of
          words. It moves in small steps, never more than 2 points a week: from about 93% known to about 94%, say, so nothing
          changes suddenly. It also updates the tutor's brief for the next week and writes a report.
        </p>
        <p>
          Run it from <Go to="/reports">Reports</Go>, or let it run every Sunday (see <Code>scripts\schedule-windows.ps1</Code>).
        </p>
      </>
    ),
  },
  {
    id: "ai",
    title: "AI explanations",
    summary: "Optional: meanings in context, sentence help and the tutor.",
    keywords: "ai gemini claude anthropic chatgpt openai gpt api key llm model explanation translation grammar tutor ollama openrouter",
    body: (
      <>
        <p>Use Gemini, Claude or ChatGPT: whichever you have an API key for.</p>
        <Steps>
          {[
            <>
              Create a key: Gemini at <strong className="text-ink">aistudio.google.com</strong> (has a free tier), Claude at{" "}
              <strong className="text-ink">platform.claude.com</strong>, or ChatGPT at <strong className="text-ink">platform.openai.com</strong>.
            </>,
            <>
              <Go to="/settings">Settings</Go> → AI explanations: pick the provider and paste the key. It works at once, no restart.
            </>,
            <>
              Press <em>Test connection</em>.
            </>,
          ]}
        </Steps>
        <p>
          <strong className="text-ink">Auto</strong> uses the first provider that has a key. Each provider has a quick model (word
          meanings, grammar, the tutor) and a deeper one (speaking feedback, the weekly review); <em>Change</em> lets you pick others
          from the models your key can use. Keys are kept in <Code>.env</Code> on this computer and are never shown again or sent to a
          phone.
        </p>
        <p>
          Other providers work too (Ollama on this computer, OpenRouter and any OpenAI-compatible service): see{" "}
          <Code>config/llm.yaml</Code>. Without a key, lookups use the dictionaries only. Only what a request needs is sent (the sentence
          you ask about, or the tutor conversation), never your history or your files.
        </p>
      </>
    ),
  },
  {
    id: "voices",
    title: "Voices: native pronunciation",
    summary: "Every word and sentence read by a native voice of the language.",
    keywords: "voice voices speech speak pronunciation audio tts text to speech accent read aloud listen",
    body: (
      <>
        <p>
          The speaker buttons (lookup panel, sentences, tutor replies, shadowing, grammar examples) use a
          neural voice of the language itself, so German sounds German even when your computer only has English voices. The laptop makes
          each clip with Microsoft's speech service (no account) and keeps it, so a sentence is sent once and replays offline.
        </p>
        <p>
          <Go to="/settings">Settings</Go> → Voices: choose a voice per language (female or male, and other regions such as Mexican
          Spanish), and press <em>Test</em>. Or choose <em>This device's voices only</em> to stay fully offline: a language your device
          has no voice for then stays silent, with a message, instead of being read with an English accent.
        </p>
        <p>On the phone the same voices come from the laptop; away from it, Android's own voices are used.</p>
      </>
    ),
  },
  {
    id: "phone",
    title: "The phone app (Android)",
    summary: "Lingo OS on your phone, complete on its own. Pair a computer only if you want to share your study between them.",
    keywords:
      "phone mobile android app sync wifi wi-fi pair pairing qr code offline alone own dictionary download apk obtainium peer optional",
    body: (
      <>
        <p>
          The phone runs the same app and keeps its own copy of everything: your time, words, level, goals and texts. It works
          without a computer. If you also use Lingo OS on a computer, you can pair them to share your study; that's optional, and
          each keeps working on its own either way.
        </p>

        <H3>Step 1 · Install the app</H3>
        <Steps>
          {[
            <>
              Install <strong className="text-ink">Obtainium</strong> on the phone (from github.com/ImranR98/Obtainium or F-Droid). It
              installs apps from GitHub and keeps them up to date.
            </>,
            <>
              In Obtainium: <em>Add app</em> → paste <Code>https://github.com/proy9714/lingo-os</Code> → <em>Add</em> →{" "}
              <em>Install</em>. Allow installs from Obtainium when Android asks.
            </>,
            <>New versions then appear in Obtainium: tap <em>Update</em>. Your data on the phone is kept.</>,
          ]}
        </Steps>
        <p className="text-sm text-ink-3">
          Without Obtainium: open github.com/proy9714/lingo-os/releases/latest on the phone, download the <Code>.apk</Code> and open it.
          Developers can also build it themselves with <Code>npm run phone</Code> (needs Android Studio; see docs/PHONE.md).
        </p>

        <H3>Step 2 · Start on the phone</H3>
        <Steps>
          {[
            <>
              Open Lingo OS and tap <strong className="text-ink">Start on this phone</strong>, then choose your language.
            </>,
            <>
              Its dictionary downloads in the background (1 to 39 MB, once), so you can look up every word on the phone, offline too.
              They're under <Go to="/settings">Settings</Go> → <strong className="text-ink">Dictionaries on this phone</strong>, where
              you can also remove one to free space.
            </>,
          ]}
        </Steps>

        <H3>What the phone does on its own</H3>
        <Bullets>
          {[
            "Reading your texts and articles, and podcasts from their feeds, with every word clickable.",
            "Opening suggested articles and YouTube videos straight from the web, with the video's subtitles, whether or not your computer is on. Nothing has to be downloaded first; downloads are for when you have no internet.",
            "Finding new videos, articles, podcasts and sites on the web by itself, in the background on Wi-Fi, or when you press Find more now. Choose the sites under Settings → New content.",
            "Searching YouTube, the news, Wikipedia and your library from Watch and Read, with the level of the first results worked out.",
            "Working out how much of a text or video you know, with word lists that come with the app: how common each word is (from wordfreq by Robyn Speer) and which forms belong to it, so geht, ging and gegangen count as one word (from Wiktionary, Jitendex and Tatoeba). All CC BY-SA 4.0.",
            "Adding YouTube videos from their links.",
            "Finding podcasts: the podcast directory searched from the phone, shows for learners and for native speakers in turn.",
            "Books, PDFs, manga, episodes to keep, AI with your own key, the tutor and shadowing (all below).",
            "Looking words up in the language's full dictionary, with the dictionary form of what you clicked (ging → gehen) and the parts of German compounds.",
            "Your words and their statuses, the timer and logging time, goals, your level (a range, never exact), backups.",
          ]}
        </Bullets>

        <H3>In your hand</H3>
        <Bullets>
          {[
            "Tap a word for its meaning. Pull the sheet up for the rest: the sentence, its grammar and the other entries.",
            "Look up a phrase: hold a word, then drag over the ones beside it. Or tap a word and add the next one with the + buttons.",
            "In a video or episode the transcript follows the speaker. Scroll it yourself and it waits; Back to the current line picks it up again. Tap a line's time, or the empty part beside its words, to play it. Details has the thumbs, Watch later and shadowing.",
            "While you read, the top bar leaves as you scroll down and comes back as you scroll up. Its Aa button has the text size, the page colour (cream, grey or black, for the evening), search and the rest. Swipe sideways to turn the page. A text opens at the paragraph where you stopped on this phone.",
            "Share a YouTube link, a web page or a text from any app and choose Lingo OS: it asks for the language, then adds and opens it.",
            "Podcasts play on with the screen off, with play, pause and 15 seconds back or ahead on the lock screen. That time counts as listening. YouTube videos stop when you leave the app.",
          ]}
        </Bullets>

        <H3>Optional · Share your study with a computer</H3>
        <Steps>
          {[
            <>
              On the computer: <Go to="/settings">Settings</Go> → <strong className="text-ink">Phone</strong>, tick{" "}
              <em>Let a phone sync over this Wi-Fi</em> (Windows may ask whether Python may use the network: allow it on{" "}
              <strong className="text-ink">private networks only</strong>), then press <strong className="text-ink">Pair a phone</strong>.
              Only port 8788 is opened, it only answers paired phones, and everything sent is encrypted.
            </>,
            <>
              On the phone: <em>Scan the code</em> on the first screen, or later under Settings → <em>Sync with a computer</em>. The code
              works once and expires after 10 minutes; you can paste its text instead of scanning.
            </>,
            <>
              They sync when the app opens with the computer in reach, and when you press <em>Sync now</em>. Each change is applied
              exactly once; if a word was changed on both, the later change wins. Without Wi-Fi in common, swap a sync file or use a
              shared folder instead (the sync screen: the link under Settings → <em>Sync with your computer</em>).
            </>,
            <>
              Paired or not, the phone answers its own screens from its own copy. While the computer is in reach it also asks it for the few
              things a phone can't do (below).
            </>,
          ]}
        </Steps>

        <H3>Books, PDFs and manga</H3>
        <Bullets>
          {[
            "Add books (.epub), PDFs and text files under Read → +. They stay on this phone and open offline. Copy-protected books and scanned PDFs can't be read.",
            "Manga: choose a .zip or .cbz with its .mokuro file inside, or the pictures and the .mokuro file together. Reading text from pictures needs a computer.",
            "Search your shelf to find words inside your texts, or tap Search in an open book.",
            "Deleting a book removes it from your shelf on all your devices. Your words and reading time stay. Backups hold your data, not the book files.",
          ]}
        </Bullets>

        <H3>Podcasts</H3>
        <Bullets>
          {[
            "Episodes with a publisher's transcript are measured. ≈ means estimated from the show's other episodes or the level it names. No level means nobody knows yet.",
            "Shows to try suggests a few new podcasts at your level every few days. Press × if one isn't for you.",
            "Press Download on an episode to hear it offline. Set the storage limit and mobile data under Downloads. When space runs out, finished episodes are removed first. Downloads run while the app is open, and go on where they stopped.",
          ]}
        </Bullets>

        <H3>YouTube playlists and channels, and your history</H3>
        <Bullets>
          {[
            "Watch → +: paste a playlist or channel link to open its videos, and save it to keep it. Searching finds playlists and channels too.",
            "Settings → Your level: import Immersion Tracker CSVs (or any list with date, title and minutes) right on the phone. Importing the same file again, or on your computer too, counts nothing twice.",
          ]}
        </Bullets>

        <H3>AI, the tutor and shadowing</H3>
        <Bullets>
          {[
            "Add your own key under Settings → AI explanations. It is encrypted on this phone, never synced or backed up. The word and sentence, or your tutor conversation, go straight to the provider you chose, which may charge you.",
            "Shadowing: recordings stay on this phone; scores sync. Record yourself first, then use Check my words. Android may send that audio to Google.",
          ]}
        </Bullets>

        <H3>What a paired computer can do for you</H3>
        <Bullets>
          {[
            "No transcript? Tap Ask your computer for a transcript. You can ask offline: your computer does it after the next sync, and the text comes back by itself. The same goes for the text of manga pages.",
            "A book that's only on your computer? Open it and tap Keep on this phone. Books you add on the phone reach the computer by themselves.",
          ]}
        </Bullets>

        <H3>Left out of the phone on purpose</H3>
        <p>Too heavy for a phone, or with no library there. A phone shows what a computer made with them, once synced:</p>
        <Bullets>
          {[
            "Whisper transcription of videos and episodes without subtitles (you can ask a paired computer for it).",
            "Manga text recognition (mokuro), which you can ask a paired computer for too. Manga that already has its text reads on the phone.",
            "Downloading videos; the phone plays YouTube in its player.",
            "The computer's natural neural voices; the phone uses Android's voices.",
            "The lingo command line and the /lingo modes for AI terminals.",
          ]}
        </Bullets>

        <H3>Troubleshooting</H3>
        <div className="flex flex-col gap-2">
          <Faq q="The phone says it can't reach the laptop">
            <Bullets>
              {[
                "Are both on the same Wi-Fi? Guest networks often keep devices apart.",
                "Is Lingo OS running on the laptop, with “Let a phone sync over this Wi-Fi” ticked? The Phone panel should say “listening on Wi-Fi”.",
                "Did Windows block it? Windows Security → Firewall & network protection → Allow an app through firewall → make sure Python is allowed on Private networks, and that your home Wi-Fi is set to Private.",
                "Is the laptop asleep? Sync needs it awake.",
              ]}
            </Bullets>
          </Faq>
          <Faq q="It worked before, but stopped after a router restart">
            <p>
              The laptop's address on the Wi-Fi may have changed. On the phone, open the sync screen → <em>Disconnect</em>, then pair
              again (Step 3). The phone keeps your study, and the old pairing leaves the laptop's list at the first sync. To avoid
              it, reserve a fixed address for the laptop in your router's settings (often called “DHCP reservation”).
            </p>
          </Faq>
          <Faq q="The QR code doesn't scan">
            <p>
              Codes expire after 10 minutes and work once: press <em>Pair a phone</em> again for a fresh one. Allow camera access when
              Android asks. You can also paste the code's text instead of scanning.
            </p>
          </Faq>
          <Faq q="Android Studio can't see my phone">
            <p>
              Check USB debugging is on, use a data cable (not a charge-only one), unlock the phone and accept the “Allow USB
              debugging?” prompt. Or install the released app with Obtainium instead (see Step 2).
            </p>
          </Faq>
          <Faq q="I lost my phone, or want to stop syncing">
            <p>
              On the laptop: Settings → Phone → <strong>Remove</strong> next to it. It can't connect again until it's paired again. To
              stop all phone syncing, untick “Let a phone sync over this Wi-Fi”; the network port closes.
            </p>
          </Faq>
        </div>
      </>
    ),
  },
  {
    id: "privacy",
    title: "Privacy: what stays here, what goes online",
    summary: "Your data never leaves this computer, except as listed here.",
    keywords: "privacy data local online network internet offline security backup backups restore export import lingo file", 
    body: (
      <>
        <p>
          Your words, history, levels, notes and recordings stay in the <Code>data</Code> folder on this computer.{" "}
          Every device backs itself up by itself, every day unless you change it in{" "}
          <strong className="text-ink">Settings → Backups</strong>, to a folder you choose: one <Code>.lingo</Code> file each time, to
          keep safe or to restore on another computer (a new install offers <em>Restore from a backup</em> on its first screen).
          Restoring puts the device back exactly as it was then, and saves the data it replaces as a backup first. Dictionaries and language models aren't in a backup: they download again. The app goes
          online only to:
        </p>
        <Bullets>
          {[
            "Play YouTube videos and fetch their captions, and search YouTube when looking for new videos.",
            "Read news, learner and other sites that suit you, look for new ones (Bing News, Google Trends and Wikipedia are asked about your subjects), and the Comprehensible Input Wiki page for your language (at most once a week).",
            "Check the podcasts you follow for new episodes, search the podcast directory, and download episodes you play.",
            "Ask the AI service you set up, only when you request an explanation or use the tutor.",
            "Send a sentence to Microsoft's speech service the first time it's read aloud (Settings → Voices can switch this off).",
            "Talk to your own paired phone over your home Wi-Fi, encrypted, if you turned phone sync on.",
          ]}
        </Bullets>
      </>
    ),
  },
  {
    id: "shortcuts",
    title: "Keyboard shortcuts",
    summary: "Faster with a keyboard.",
    keywords: "keyboard shortcuts keys hotkeys space arrow escape",
    body: (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-left text-sm">
          <tbody className="divide-y divide-white/8">
            {(
              [
                ["Anywhere", <><Kbd>Ctrl</Kbd> + <Kbd>L</Kbd></>, "Log offline time"],
                ["Anywhere", <Kbd key="esc">Esc</Kbd>, "Close the word panel or a dialog"],
                ["Video player", <Kbd key="sp">Space</Kbd>, "Play / pause"],
                ["Video player", <><Kbd>←</Kbd> <Kbd>→</Kbd></>, "Previous / next line"],
                ["Video player", <Kbd key="r">R</Kbd>, "Repeat the current line"],
                ["Reader, manga", <><Kbd>←</Kbd> <Kbd>→</Kbd></>, "Previous / next page"],
                ["Level test", <><Kbd>1</Kbd> – <Kbd>4</Kbd></>, "Pick that meaning"],
                ["Level test", <><Kbd>N</Kbd> or <Kbd>0</Kbd></>, "I don't know it"],
                ["Tutor", <Kbd key="en">Enter</Kbd>, "Send (Shift + Enter for a new line)"],
              ] as [string, ReactNode, string][]
            ).map(([where, keys, what], n) => (
              <tr key={n}>
                <td className="py-2.5 pr-4 text-ink-3">{where}</td>
                <td className="py-2.5 pr-4 whitespace-nowrap">{keys}</td>
                <td className="py-2.5 text-ink">{what}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ),
  },
  {
    id: "faq",
    title: "Questions and problems",
    summary: "Quick answers to common issues.",
    keywords: "faq troubleshooting problem error not working empty missing slow",
    body: (
      <div className="flex flex-col gap-2">
        <Faq q="I see no suggestions">
          <p>
            Suggestions skip everything you've watched. If none are left, a background search starts on its own (watch for{" "}
            <em>Finding new content</em> in the top bar). It takes a minute or two. You can also press <em>Find more now</em> at the
            end of the list on Watch or Read.
          </p>
        </Faq>
        <Faq q="Suggestions are too easy or too hard">
          <p>
            Rate a few
            things you've watched or read (Very easy … Very hard): each rating moves your "just right" level at once. Marking
            words as Known or Learning while you watch also helps, and the weekly review adjusts difficulty a little each week.
          </p>
        </Faq>
        <Faq q="I keep seeing a channel or topic I don't like">
          <p>
            Press <strong>×</strong> on its cards (on a phone, ⋮ and then Not interested), or 👎 at the top of one you opened. Then press <strong>Why?</strong> to
            never see that channel again, or to see less of the subject or kind of content. A 👍 on things you do like helps just as much
            in the other direction.
          </p>
        </Faq>
        <Faq q="A video has no transcript">
          <p>
            Some videos have no captions in the language. Suggested videos always have them; for videos you add yourself, the player
            offers to fetch captions if they exist.
          </p>
        </Faq>
        <Faq q="“Can't reach Lingo OS”">
          <p>
            Lingo OS isn't running on this computer. In the project folder run <Code>npm run dev</Code>, then reload the page.
          </p>
        </Faq>
        <Faq q="Searching stopped early / YouTube asked to sign in">
          <p>
            YouTube sometimes asks automated requests to slow down. The app stops right away and waits (an hour at first, up to 12 hours if it keeps happening) before searching
            YouTube again on its own. Articles keep coming meanwhile.
          </p>
        </Faq>
      </div>
    ),
  },
  {
    id: "terminal",
    title: "For AI terminals",
    summary: "Operate Lingo OS from Claude Code, Gemini CLI or Codex.",
    keywords: "terminal cli lingo command claude gemini codex agent",
    body: (
      <>
        <p>
          In an AI terminal opened in the project folder, type <Code>/lingo</Code> followed by a mode, for example{" "}
          <Code>/lingo status de</Code>, <Code>/lingo recommend</Code>, <Code>/lingo update-content</Code>,{" "}
          <Code>/lingo plan-week</Code> or <Code>/lingo doctor</Code> to check the setup. The modes are described in{" "}
          <Code>AGENTS.md</Code>.
        </p>
      </>
    ),
  },
];
