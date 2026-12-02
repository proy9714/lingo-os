import { useRef } from "react";

import { useInfiniteSentinel } from "./useInfiniteSentinel";

/** What a paged list needs to give (TanStack's useInfiniteQuery result fits, and so does the search's own pager). */
export interface Pager {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  /** the last request for the next page failed */
  isFetchNextPageError: boolean;
  fetchNextPage: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
}

/**
 * Infinite scroll for every list (Watch, Read, Listen, the library, search results), so they all behave alike:
 *
 * - the next page loads when the end of the list comes within ~1.5 screens;
 * - one request at a time: a second scroll event, or a render before the answer arrives, asks for nothing (and
 *   `cancelRefetch: false` keeps TanStack from cancelling and re-sending the page already on its way);
 * - after a page fails, it stops asking until you press Retry, so a source that's down isn't hammered, and what's
 *   already loaded stays on screen;
 * - pages are only ever appended below, so the items you're looking at don't move.
 */
export function useInfiniteList<T extends HTMLElement = HTMLDivElement>(pager: Pager, count: number) {
  const inFlight = useRef(false);
  const load = () => {
    if (inFlight.current || !pager.hasNextPage || pager.isFetchingNextPage) return;
    inFlight.current = true;
    void pager.fetchNextPage({ cancelRefetch: false }).finally(() => {
      inFlight.current = false;
    });
  };
  const failed = pager.isFetchNextPageError;
  const sentinel = useInfiniteSentinel<T>(
    () => {
      if (!failed) load();
    },
    pager.hasNextPage && !failed,
    count,
  );
  return {
    /** put this on an empty element after the list */
    sentinel,
    /** a page is on its way */
    loading: pager.isFetchingNextPage,
    /** the last page failed: show Retry */
    failed,
    retry: load,
    /** nothing more to load */
    atEnd: !pager.hasNextPage,
  };
}
