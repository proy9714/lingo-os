import { BottomSheet } from "../components/BottomSheet";
import { usePhoneLayout } from "../lib/layout";
import { paragraphAt, placeIn, savePlace } from "../lib/readingPlace";
import { repeatsTitle, samePicture } from "../lib/repeats";
import { usePageTitle } from "../state/page";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { FuriganaToggle } from "../lib/furigana";
import { tick } from "../lib/haptic";
import { keyIsTaken } from "../lib/keys";
import { PAPERS, setPaper, usePaper } from "../lib/paper";
import { swipePages, type Side } from "../lib/swipe";
import { saveProgress } from "../lib/readProgress";
import { CompletedButton } from "../components/CompletedButton";
import { OpinionButtons } from "../components/OpinionButtons";
import { LaterButton } from "../components/cards";
import { BackLink } from "../lib/nav";
import { api } from "../api/client";
import { useContentItem, usePageList, useReaderPage } from "../api/hooks";
import { DifficultyRating } from "../components/DifficultyRating";
import type { ContentItem, ReaderParagraph } from "../api/types";
import { TokenLine } from "../components/TokenLine";
import { Button, Chip, Panel, Skeleton, cx } from "../components/ui";
import { splitSentences } from "../lib/sentences";
import { useEngagement } from "../lib/useEngagement";
import { useTracker } from "../lib/useTracker";
import { useLookupStore } from "../state/lookup";
import { DownloadButton } from "../components/DownloadButton";
import { DeleteText } from "../components/OwnFiles";
import { FileFromComputer } from "../components/RequestsPanel";
import { SearchInBook } from "../components/TextSearch";
import { useCounting } from "../local/import-progress";
import { UpNext } from "../components/UpNext";

/** Reading counts while the page is open and you've scrolled, clicked or moved the mouse in the last 3 minutes. */
const IDLE_AFTER_MS = 180_000;
const SIZES = [17, 19, 21, 24];
/** Where on the screen reading starts: under the app bar. */
const READ_FROM = 96;

function loadSize(): number {
  try {
    const value = Number(window.localStorage.getItem("lingo.reader.size"));
    return SIZES.includes(value) ? value : 19;
  } catch {
    return 19;
  }
}

export function ReaderPage() {
  const { itemId } = useParams({ strict: false }) as { itemId: string };
  const id = Number(itemId);
  const item = useContentItem(id);
  const [page, setPage] = useState<number | null>(null);
  const [size, setSize] = useState(loadSize);
  const reader = useReaderPage(id, page ?? 1, page !== null); // (opening a page is what keeps your place: never page 1 on the way to another)
  const pageList = usePageList(id);
  const lookupOpen = useLookupStore((s) => s.selection !== null);
  const closeLookup = useLookupStore((s) => s.close);
  const top = useRef<HTMLDivElement>(null);

  // a place found by a search (?page=3&at=41): the page opens there, with the paragraph marked for a moment
  const asked = useSearch({ strict: false }) as { page?: unknown; at?: unknown; find?: unknown };
  const navigate = useNavigate();
  const [spot, setSpot] = useState<number | null>(null);
  const [searching, setSearching] = useState<string | null>(null); // the words it starts with
  const counted = useCounting().get(id);
  useEffect(() => {
    if (asked.page === undefined && asked.find === undefined) return;
    if (Number(asked.page) >= 1) setPage(Math.trunc(Number(asked.page)));
    if (asked.at !== undefined) setSpot(Number(asked.at));
    if (asked.find !== undefined) setSearching(String(asked.find));
    void navigate({ to: ".", search: ((prev: Record<string, unknown>) => ({ ...prev, page: undefined, at: undefined, find: undefined })) as never, replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asked.page, asked.at, asked.find]);
  const spotHere = spot !== null && !reader.isPlaceholderData && Boolean(reader.data?.paragraphs.some((p) => p.seq === spot));
  useEffect(() => {
    if (!spotHere) return;
    const frame = window.requestAnimationFrame(() => document.getElementById(`p-${spot}`)?.scrollIntoView({ block: "center" }));
    const timer = window.setTimeout(() => setSpot(null), 4000);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [spotHere, spot]);

  // Resume where you left off.
  useEffect(() => {
    if (page !== null || !item.data || asked.page !== undefined) return;
    const match = /^page:(\d+)$/.exec(item.data.position_ref ?? "");
    setPage(match ? Number(match[1]) : 1);
  }, [item.data, page, asked.page]);

  // The paragraph you were at, on this device: back to it once its page is there, and kept as you scroll.
  const arrived = useRef<string | null>(null);
  const shown = reader.data && !reader.isPlaceholderData ? reader.data.page : null;
  const skipPlace = useRef(false); // a search or a page you turned to says where to be
  if (asked.page !== undefined || asked.at !== undefined) skipPlace.current = true;
  useEffect(() => {
    if (shown === null || page === null) return;
    const here = `${id}:${shown}`;
    let frame = 0;
    let settle = () => {};
    if (arrived.current !== here) {
      const place = skipPlace.current ? null : placeIn(id, shown);
      const there = () => {
        skipPlace.current = false;
        arrived.current = here;
      };
      if (!place || (place.seq === 0 && place.into === 0)) there();
      else {
        frame = window.requestAnimationFrame(() => {
          there(); // only now: run again before this frame, it still goes there
          const align = () => {
            const box = document.getElementById(`p-${place.seq}`)?.getBoundingClientRect();
            if (box) window.scrollBy({ top: box.top + place.into * box.height - READ_FROM });
          };
          align();
          // pictures above that arrive now would push it away: held there until they're in, or you move yourself
          const hands = ["touchstart", "wheel", "keydown", "pointerdown"] as const;
          const article = document.getElementById("reading");
          const timer = window.setTimeout(() => settle(), 6000);
          settle = () => {
            window.clearTimeout(timer);
            article?.removeEventListener("load", align, true);
            for (const hand of hands) window.removeEventListener(hand, settle);
          };
          article?.addEventListener("load", align, true); // a picture's load doesn't bubble
          for (const hand of hands) window.addEventListener(hand, settle, { passive: true });
        });
      }
    }
    let timer = 0;
    const keep = () => {
      timer = 0;
      const article = document.getElementById("reading");
      if (!article) return;
      if (article.getBoundingClientRect().top > READ_FROM) return savePlace(id, { page: shown, seq: 0, into: 0 }); // at the top
      const paragraphs = [...article.querySelectorAll<HTMLElement>("p[id^='p-']")].map((el) => {
        const { top: from, bottom } = el.getBoundingClientRect();
        return { seq: Number(el.id.slice(2)), top: from, bottom };
      });
      const place = paragraphAt(paragraphs, READ_FROM);
      if (place) savePlace(id, { page: shown, ...place });
    };
    const onScroll = () => {
      timer ||= window.setTimeout(keep, 400);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.cancelAnimationFrame(frame);
      settle();
      window.clearTimeout(timer);
      window.removeEventListener("scroll", onScroll);
    };
  }, [id, shown, page]);

  // the text as it's kept here knows the page too: opened again soon, it opens there
  const qc = useQueryClient();
  useEffect(() => {
    if (shown === null) return;
    qc.setQueryData<ContentItem>(["content-item", id], (kept) => kept && { ...kept, position_ref: `page:${shown}` });
  }, [qc, id, shown]);

  const total = reader.data?.pages ?? pageList.data?.total ?? 1;
  const current = reader.data?.page ?? page ?? 1;

  const go = (next: number) => {
    const target = Math.max(1, Math.min(total, next));
    if (target === current) return;
    if (target > current) void saveProgress(id, current, total).catch(() => undefined);
    closeLookup();
    skipPlace.current = true;
    setPage(target);
    top.current?.scrollIntoView({ block: "start" });
  };
  const finish = () => void saveProgress(id, total, total).catch(() => undefined);

  const lang = item.data?.language ?? "de";
  const forward: Side = lang === "ar" ? "right" : "left"; // Arabic pages turn the other way

  // The next page is fetched ahead, so turning to it doesn't wait.
  useEffect(() => {
    if (shown === null || shown >= total) return;
    const timer = window.setTimeout(() => void qc.prefetchQuery({ queryKey: ["reader", id, shown + 1], queryFn: () => api.readerPage(id, shown + 1, true), staleTime: 60_000 }), 1200);
    return () => window.clearTimeout(timer);
  }, [qc, id, shown, total]);

  // Swipe the page sideways to turn it.
  const ready = Boolean(reader.data);
  const turned = useRef<Side | null>(null);
  const swipe = useRef({ can: (_side: Side): boolean => false, onSwipe: (_side: Side): void => undefined });
  swipe.current = {
    can: (side) => (side === forward ? current < total : current > 1),
    onSwipe: (side) => {
      tick();
      turned.current = side;
      go(side === forward ? current + 1 : current - 1);
    },
  };
  useEffect(() => {
    const article = document.getElementById("reading");
    return article ? swipePages(article, () => swipe.current) : undefined;
  }, [ready]);
  useEffect(() => {
    const side = turned.current;
    turned.current = null;
    if (shown === null || !side || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if (shown === null) turned.current = side; // the page isn't there yet
      return;
    }
    // the new page comes in from the side it was pulled from
    document.getElementById("reading")?.animate([{ transform: `translateX(${side === "left" ? 48 : -48}px)`, opacity: 0.4 }, { transform: "none", opacity: 1 }], { duration: 180, easing: "ease-out" });
  }, [shown]);

  // Left/right arrow keys turn pages (not while typing).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (keyIsTaken(event)) return;
      const step = forward === "left" ? 1 : -1;
      if (event.key === "ArrowRight") go(current + step);
      if (event.key === "ArrowLeft") go(current - step);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const engaged = useEngagement(IDLE_AFTER_MS);
  useTracker({
    lang,
    activity: item.data?.type === "article" ? "article" : "reading",
    label: "Reading",
    contentItemId: item.data ? id : undefined,
    active: Boolean(reader.data) && (engaged || lookupOpen),
  });

  const changeSize = (delta: number) => {
    const next = SIZES[Math.max(0, Math.min(SIZES.length - 1, SIZES.indexOf(size) + delta))];
    setSize(next);
    try {
      window.localStorage.setItem("lingo.reader.size", String(next));
    } catch {
      // not remembered
    }
  };

  const phone = usePhoneLayout();
  const paper = usePaper();
  const [more, setMore] = useState(false);
  usePageTitle(
    item.data?.creator ?? "Read",
    undefined,
    phone && item.data ? { icon: "text", label: "Text size, page colour, search and more", run: () => setMore(true) } : undefined,
    true,
  );
  if (item.isError) {
    return (
      <Panel role="alert">
        <p className="text-sm">This item could not be loaded: {item.error.message}</p>
        <Link to="/read" className="mt-3 inline-block text-sm text-accent underline">
          Back to your shelf
        </Link>
      </Panel>
    );
  }

  const data = reader.data;
  const title = item.data?.title;
  // the page's own title line: its words can be looked up, so it stands in for the title above rather than under it
  const heading =
    title && data?.page === 1 && !reader.isPlaceholderData ? data.paragraphs.filter((p) => !p.image).slice(0, 2).find((p) => repeatsTitle(p.text, title)) : undefined;
  const lead = data?.page === 1 && typeof item.data?.metadata?.image === "string" ? item.data.metadata.image : null;
  const headline = heading ? <TokenLine lang={lang} text={heading.text} tokens={heading.tokens} sentence={heading.text.trim()} locator={(heading.locator ?? `seq:${heading.seq}`).split("|")[0]} contentItemId={id} theme="dark" /> : (title ?? " ");
  const share = data?.summary?.known_share;
  const facts = [
    share !== null && share !== undefined ? `≈ ${Math.round(share * 100)}% known` : null,
    share !== null && share !== undefined && data?.summary ? `${data.summary.new_words} likely new` : null,
    counted !== undefined ? `counting its words ${Math.round(counted * 100)}%` : null,
    total > 1 ? `page ${current} of ${total}` : null,
  ].filter(Boolean);
  return (
    <div ref={top} className="flex scroll-mt-24 flex-col gap-4">
      {phone ? (
        <header className="px-1">
          <h1 lang={heading && lang} className="text-[22px] leading-snug font-bold tracking-tight">{headline}</h1>
          {facts.length > 0 && <p className="mt-1 text-[13px] text-ink-3">{facts.join(" · ")}</p>}
        </header>
      ) : (
      <header className="flex flex-wrap items-end justify-between gap-3 px-1 pt-1">
        <div className="min-w-0">
          <BackLink to="/read" label="Read" className="text-xs font-medium text-ink-3 hover:text-ink" />
          <h1 lang={heading && lang} className="mt-1 text-2xl font-bold tracking-tight">{headline}</h1>
          {item.data?.creator && <p className="mt-1 text-sm text-ink-2">{item.data.creator}</p>}
        </div>
        <div className="action-strip flex flex-wrap items-center gap-1.5">
          {item.data && <DownloadButton item={item.data} compact />}
          {item.data && (
            <LaterButton id={item.data.id} title={item.data.title} later={Boolean(item.data.metadata?.saved_at)} kind="reading" variant="plain" />
          )}
          {item.data && <OpinionButtons id={item.data.id} opinion={item.data.metadata?.opinion} kind="text" />}
          {item.data && <CompletedButton id={item.data.id} kind="text" finished={item.data.status === "finished"} />}
          <Button variant="ghost" aria-expanded={searching !== null} onClick={() => setSearching((v) => (v === null ? "" : null))}>
            Search
          </Button>
          {lang === "ja" && (
            <FuriganaToggle className="min-h-10 rounded-xl px-3 text-xs font-semibold text-ink-2 transition hover:bg-white/8 hover:text-ink" />
          )}
          <Button variant="ghost" aria-label="Smaller text" disabled={size === SIZES[0]} onClick={() => changeSize(-1)}>
            A−
          </Button>
          <Button variant="ghost" aria-label="Larger text" disabled={size === SIZES[SIZES.length - 1]} onClick={() => changeSize(1)}>
            A+
          </Button>
          <PaperPicker compact />
          {item.data && <DeleteText item={item.data} back="/read" />}
        </div>
      </header>
      )}
      {phone && item.data && (
        <BottomSheet open={more} onClose={() => setMore(false)} label="Text size, page colour, search and more">
          <div className="flex flex-col gap-4 px-5">
            <div role="group" aria-label="Text size" className="flex items-center gap-2">
              <Button aria-label="Smaller text" disabled={size === SIZES[0]} onClick={() => changeSize(-1)}>
                A−
              </Button>
              <span lang={lang} aria-hidden="true" className="min-w-0 flex-1 truncate text-center font-serif" style={{ fontSize: `${size}px` }}>
                {item.data.title}
              </span>
              <Button aria-label="Larger text" disabled={size === SIZES[SIZES.length - 1]} onClick={() => changeSize(1)}>
                A+
              </Button>
            </div>
            <PaperPicker />
            <Button
              onClick={() => {
                setMore(false);
                setSearching("");
              }}
            >
              Search in this text
            </Button>
            {total > 1 && (
              <PagePicker
                current={current}
                total={total}
                titles={pageList.data?.pages ?? []}
                onPick={(n) => {
                  setMore(false);
                  go(n);
                }}
              />
            )}
            {lang === "ja" && <FuriganaToggle className="min-h-12 rounded-full border border-white/14 px-4 text-sm font-semibold text-ink-2" />}
            <div className="flex flex-wrap items-center gap-2.5">
              <LaterButton id={item.data.id} title={item.data.title} later={Boolean(item.data.metadata?.saved_at)} kind="reading" variant="plain" />
              <OpinionButtons id={item.data.id} opinion={item.data.metadata?.opinion} kind="text" />
              <CompletedButton id={item.data.id} kind="text" finished={item.data.status === "finished"} />
              <DownloadButton item={item.data} />
              <DeleteText item={item.data} back="/read" />
            </div>
          </div>
        </BottomSheet>
      )}

      <FileFromComputer itemId={id} />
      <SearchInBook
        itemId={id}
        lang={lang}
        open={searching !== null}
        start={searching ?? ""}
        onClose={() => setSearching(null)}
        onPick={(hit) => {
          setSearching(null);
          closeLookup();
          skipPlace.current = true;
          setPage(hit.page);
          setSpot(hit.seq);
        }}
      />

      {/* nothing to show without a frequency list (a phone alone) and with one page: no empty bar */}
      {!phone && ((share !== null && share !== undefined) || (item.data?.coverage !== null && item.data?.coverage !== undefined) || total > 1 || counted !== undefined) && (
      <div className="glass flex flex-wrap items-center gap-2 rounded-2xl px-4 py-3 text-sm">
        {share !== null && share !== undefined && <Chip tone="accent">≈ {Math.round(share * 100)}% of this page likely known</Chip>}
        {share !== null && share !== undefined && data?.summary && <Chip>{data.summary.new_words} likely new</Chip>}
        {item.data?.coverage !== null && item.data?.coverage !== undefined && (
          <Chip>whole text ≈ {Math.round(item.data.coverage * 100)}%</Chip>
        )}
        {counted !== undefined && <Chip>counting its words {Math.round(counted * 100)}%</Chip>}
        <PagePicker
          current={current}
          total={total}
          titles={pageList.data?.pages ?? []}
          onPick={(n) => go(n)}
        />
      </div>
      )}

      {reader.isError && !data ? (
        <Panel role="alert">Could not load this page: {reader.error.message}</Panel>
      ) : !data ? (
        <Skeleton className="h-[60vh] rounded-[20px]" />
      ) : (
        <article
          id="reading"
          className={cx(
            "reading-page touch-pan-y touch-pinch-zoom rounded-[20px] px-5 py-8 shadow-[0_30px_60px_rgb(0_0_0/0.35)] transition-opacity md:px-14 md:py-12",
            paper.page,
            reader.isPlaceholderData && "opacity-60",
          )}
        >
          <div
            className={cx("mx-auto max-w-[680px] leading-[1.9]", ["ja", "zh", "ko", "hi", "bn", "ar"].includes(lang) ? "font-sans" : "font-serif")}
            style={{ fontSize: `${size}px` }}
          >
            {data.page === 1 && typeof item.data?.metadata?.image === "string" && (
              <Picture src={item.data.metadata.image} lead dark={paper.words === "dark"} />
            )}
            {data.title && (
              <h2 className="mb-6 text-[1.35em] leading-snug font-bold" lang={lang}>
                {data.title}
              </h2>
            )}
            {data.paragraphs.map((paragraph) =>
              paragraph.image && lead && samePicture(lead, paragraph.image) ? null : paragraph.image ? (
                <Picture key={paragraph.seq} src={paragraph.image} dark={paper.words === "dark"} />
              ) : ((data.title && paragraph.text === data.title) || paragraph === heading) && paragraph.seq !== spot ? null : (
                <Paragraph key={paragraph.seq} lang={lang} paragraph={paragraph} contentItemId={id} marked={paragraph.seq === spot} theme={paper.words} />
              ),
            )}
          </div>
        </article>
      )}

      {item.data && (
        <div className="glass rounded-2xl px-4 py-3">
          <DifficultyRating itemId={id} value={item.data.difficulty} kind="text" />
          <p className="mt-1.5 text-xs text-ink-3">Your rating tunes how hard your suggested articles and books are.</p>
        </div>
      )}

      <nav aria-label="Pages" className="flex items-center justify-between gap-3 pb-4">
        {total > 1 && (
          <>
            <Button disabled={current <= 1} onClick={() => go(current - 1)}>
              ← Previous
            </Button>
            <span className="text-sm text-ink-2">
              Page {current} of {total}
              {phone && <span className="block text-center text-xs text-ink-3">or swipe</span>}
            </span>
          </>
        )}
        {current < total ? (
          <Button variant="primary" onClick={() => go(current + 1)}>
            Next →
          </Button>
        ) : (
          <Button variant="primary" onClick={finish} className={total > 1 ? undefined : "phone:w-full md:ml-auto"}>
            Mark as finished
          </Button>
        )}
      </nav>
      {(current >= total || total <= 1) && <UpNext itemId={id} kind="reading" title="Read next" className="pb-4" />}
    </div>
  );
}

/** A picture from the article: the lead picture on top of the first page, others where they were in the text. */
function Picture({ src, lead = false, dark = false }: { src: string; lead?: boolean; dark?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <figure className={cx("anim-fade mx-auto mb-[1.2em] overflow-hidden rounded-xl", dark ? "bg-white/5 brightness-85" : "bg-black/5", lead ? "-mt-2" : "")}>
      <img
        src={src}
        alt=""
        loading={lead ? "eager" : "lazy"}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={cx("block w-full object-cover", lead ? "max-h-[420px]" : "max-h-[520px]")}
      />
    </figure>
  );
}

function Paragraph({ lang, paragraph, contentItemId, marked, theme }: { lang: string; paragraph: ReaderParagraph; contentItemId: number; marked: boolean; theme: "paper" | "dark" }) {
  const sentences = useMemo(() => splitSentences(paragraph.text, paragraph.tokens), [paragraph]);
  return (
    <p id={`p-${paragraph.seq}`} className={cx("mb-[1em] rounded-md transition-colors duration-700", marked && (theme === "dark" ? "bg-amber-300/25" : "bg-amber-300/50"))} lang={lang}>
      {sentences.map((sentence) => (
        <TokenLine
          key={sentence.start}
          lang={lang}
          text={sentence.text}
          tokens={sentence.tokens}
          sentence={sentence.text.trim()}
          locator={`${(paragraph.locator ?? `seq:${paragraph.seq}`).split("|")[0]}@${sentence.start}`}
          contentItemId={contentItemId}
          theme={theme}
        />
      ))}
    </p>
  );
}

/** What the text is read on. */
function PaperPicker({ compact = false }: { compact?: boolean }) {
  const paper = usePaper();
  return (
    <div role="group" aria-label="Page colour" className={cx("flex items-center", compact ? "gap-0.5" : "gap-2")}>
      {PAPERS.map((p) => (
        <button
          key={p.id}
          type="button"
          aria-pressed={paper.id === p.id}
          aria-label={compact ? `${p.label} page` : undefined}
          title={compact ? `${p.label} page` : undefined}
          onClick={() => setPaper(p.id)}
          className={
            compact
              ? "grid size-10 place-items-center rounded-xl transition hover:bg-white/8"
              : cx("press min-h-12 flex-1 rounded-2xl text-sm font-semibold", p.swatch, paper.id === p.id ? "outline-2 outline-offset-2 outline-accent" : "outline-1 outline-white/20")
          }
        >
          {compact ? <span className={cx("size-5 rounded-full", p.swatch, paper.id === p.id ? "outline-2 outline-offset-2 outline-accent" : "outline-1 outline-white/35")} /> : p.label}
        </button>
      ))}
    </div>
  );
}

function PagePicker({
  current,
  total,
  titles,
  onPick,
}: {
  current: number;
  total: number;
  titles: { n: number; title: string | null }[];
  onPick: (n: number) => void;
}) {
  if (total <= 1) return null;
  // Label each page with the chapter it belongs to.
  let chapter = "";
  const options = titles.map((p) => {
    if (p.title) chapter = p.title;
    return { n: p.n, label: chapter ? `${p.n} · ${chapter.slice(0, 48)}` : String(p.n) };
  });
  return (
    <label className="ml-auto flex items-center gap-2 text-xs text-ink-2">
      Go to
      <select
        value={current}
        onChange={(e) => onPick(Number(e.target.value))}
        className="min-h-9 max-w-[260px] rounded-lg border border-white/14 bg-surface px-2 text-sm text-ink"
      >
        {(options.length ? options : Array.from({ length: total }, (_, i) => ({ n: i + 1, label: String(i + 1) }))).map((o) => (
          <option key={o.n} value={o.n}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}
