import type { ReactNode } from "react";

import { Spinner } from "./Suggestions";
import { Button, cx } from "./ui";

/**
 * The end of every infinite list: a quiet "loading more", a failed page with Retry (what's loaded stays), or the end
 * of the list. `end` is what to say there; leave it out where the page says it another way.
 */
export function ListFooter({
  loading = false,
  failed,
  error,
  onRetry,
  atEnd = false,
  end,
  className,
}: {
  /** leave out where skeleton cards already show it */
  loading?: boolean;
  failed: boolean;
  error?: string | null;
  onRetry: () => void;
  atEnd?: boolean;
  end?: ReactNode;
  className?: string;
}) {
  if (failed) {
    return (
      <div role="alert" className={cx("flex flex-wrap items-center gap-3 rounded-2xl border border-red-400/25 bg-red-500/[0.07] px-4 py-3 text-sm text-red-100", className)}>
        <span className="min-w-0 flex-1">Couldn't load more{error ? `: ${error}` : ""}. Everything above is still here.</span>
        <Button variant="secondary" className="min-h-9 px-3" onClick={onRetry}>
          Try again
        </Button>
      </div>
    );
  }
  if (loading) {
    return (
      <p role="status" className={cx("flex items-center justify-center gap-2 py-2 text-sm text-ink-3", className)}>
        <Spinner /> Loading more…
      </p>
    );
  }
  if (atEnd && end) {
    return (
      <p role="status" className={cx("py-2 text-center text-sm text-ink-3", className)}>
        {end}
      </p>
    );
  }
  return null;
}
