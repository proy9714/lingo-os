// Searching inside texts: every text on your shelf (Read), or one book (the reader). A result opens at its page.
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { api } from "../api/client";
import type { TextSearch } from "../api/types";
import { usePhoneLayout } from "../lib/layout";
import { BottomSheet } from "./BottomSheet";
import { Button, Panel, Skeleton } from "./ui";

type Hit = TextSearch["items"][number]["hits"][number];

export function useTyped(value: string, ms = 300): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value.trim()), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function HitText({ hit, lang }: { hit: Hit; lang: string }) {
  return (
    <>
      <span lang={lang} className="line-clamp-3 min-w-0 flex-1 text-[15px] leading-relaxed text-ink-2">
        {hit.before}
        <mark className="rounded-sm bg-accent/25 text-ink">{hit.match}</mark>
        {hit.after}
      </span>
      <span className="shrink-0 pt-0.5 text-xs text-ink-3">p. {hit.page}</span>
    </>
  );
}

const ROW = "press flex min-h-12 w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition hover:bg-white/6";

/** What the texts on your shelf say about it, under the titles that match. */
export function ShelfTextResults({ lang, q }: { lang: string; q: string }) {
  const found = useQuery({ queryKey: ["text-search", lang, q], queryFn: () => api.searchTexts(lang, q), enabled: q.length > 0, staleTime: 30_000 });
  if (!q) return null;
  return (
    <section aria-label="Inside your texts" aria-live="polite" className="flex flex-col gap-3">
      <h2 className="px-1 text-lg font-bold">
        Inside your texts{found.data && found.data.total > 0 && <span className="text-sm font-medium text-ink-3"> · {found.data.total}</span>}
      </h2>
      {found.isPending ? (
        <Skeleton className="h-32 rounded-[20px]" />
      ) : found.isError ? (
        <Panel role="alert">The search didn't work: {found.error.message}</Panel>
      ) : found.data.items.length === 0 ? (
        <Panel>
          <p className="text-sm text-ink-2">None of your texts has these words.</p>
        </Panel>
      ) : (
        found.data.items.map(({ item, total, hits }) => (
          <Panel key={item.id} className="p-3 phone:p-3">
            <h3 lang={lang} className="truncate px-3 pt-1 pb-1.5 text-[15px] font-semibold">
              {item.title}
            </h3>
            <ul>
              {hits.map((hit) => (
                <li key={hit.seq}>
                  <Link
                    to={item.type === "manga_volume" ? "/manga/$itemId" : "/read/$itemId"}
                    params={{ itemId: String(item.id) }}
                    search={{ page: hit.page, at: hit.seq } as never}
                    className={ROW}
                  >
                    <HitText hit={hit} lang={lang} />
                  </Link>
                </li>
              ))}
            </ul>
            {total > hits.length && (
              <Link
                to={item.type === "manga_volume" ? "/manga/$itemId" : "/read/$itemId"}
                params={{ itemId: String(item.id) }}
                search={{ find: q } as never}
                className="press flex min-h-12 items-center rounded-xl px-3 text-sm font-semibold text-accent hover:bg-white/6"
              >
                All {total} places
              </Link>
            )}
          </Panel>
        ))
      )}
    </section>
  );
}

/** Search in the book that's open: a sheet on a phone, a panel over the text elsewhere. */
export function SearchInBook({ itemId, lang, open, start = "", onClose, onPick }: { itemId: number; lang: string; open: boolean; start?: string; onClose: () => void; onPick: (hit: Hit) => void }) {
  const phone = usePhoneLayout();
  const body = <BookSearch key={start} itemId={itemId} lang={lang} start={start} onPick={onPick} />;
  if (phone) {
    return (
      <BottomSheet open={open} onClose={onClose} label="Search in this book" title="Search in this book">
        {body}
      </BottomSheet>
    );
  }
  if (!open) return null;
  return (
    <Panel aria-label="Search in this book" className="anim-fade">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="font-semibold">Search in this book</h2>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <div className="max-h-[50vh] overflow-y-auto">{body}</div>
    </Panel>
  );
}

function BookSearch({ itemId, lang, start, onPick }: { itemId: number; lang: string; start: string; onPick: (hit: Hit) => void }) {
  const [query, setQuery] = useState(start);
  const q = useTyped(query);
  const found = useInfiniteQuery({
    queryKey: ["text-search", itemId, q],
    queryFn: ({ pageParam }) => api.searchInItem(itemId, q, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    enabled: q.length > 0,
    staleTime: 30_000,
  });
  const hits = found.data?.pages.flatMap((page) => page.items[0]?.hits ?? []) ?? [];
  const total = found.data?.pages[0]?.total ?? 0;
  return (
    <div className="flex flex-col gap-2 phone:px-4">
      <input
        type="search"
        lang={lang}
        aria-label="Words to look for"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Words to look for"
        maxLength={100}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        enterKeyHint="search"
        className="min-h-12 w-full rounded-2xl border border-white/14 bg-surface px-4 text-base text-ink placeholder:text-ink-3"
      />
      <p role="status" className="px-1 text-sm text-ink-3">
        {!q ? "" : found.isPending ? "Searching…" : found.isError ? `The search didn't work: ${found.error.message}` : total === 0 ? "Not in this book." : `${total} ${total === 1 ? "place" : "places"}`}
      </p>
      <ul>
        {hits.map((hit) => (
          <li key={hit.seq}>
            <button type="button" className={ROW} onClick={() => onPick(hit)}>
              <HitText hit={hit} lang={lang} />
            </button>
          </li>
        ))}
      </ul>
      {found.hasNextPage && (
        <Button disabled={found.isFetchingNextPage} onClick={() => void found.fetchNextPage()}>
          {found.isFetchingNextPage ? "Loading…" : "Show more"}
        </Button>
      )}
    </div>
  );
}
