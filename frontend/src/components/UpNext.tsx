import { useRelated } from "../api/hooks";
import type { PickKind, UpNextPick } from "../api/types";
import { PickRow } from "./cards";
import { Skeleton, cx } from "./ui";

const LEADS: Record<NonNullable<UpNextPick["related"]>, string> = {
  next: "Next in the series",
  owner: "More from here",
  topic: "Similar topic",
  for_you: "Picked for you",
};
const KIND_WORDS: Record<PickKind, string> = { video: "video", podcast: "podcast", reading: "to read", manga: "manga" };

/**
 * Up next, like a video site's: beside a video or episode and after a text. The next one in its series first, then more
 * from the same channel, show or site and things on a similar topic (a podcast or article on the same subject mixed in),
 * each ranked for you like every other suggestion. Cards count as shown, so passing them by teaches the suggestions too.
 */
export function UpNext({ itemId, kind, title = "Up next", className }: { itemId: number; kind: PickKind; title?: string; className?: string }) {
  const related = useRelated(itemId);
  const items = related.data?.items ?? [];
  if (related.isError || (related.isSuccess && items.length === 0)) return null;
  return (
    <section aria-labelledby={`up-next-${itemId}`} className={cx("flex flex-col gap-2.5", className)}>
      <h2 id={`up-next-${itemId}`} className="px-1 text-[13px] font-semibold tracking-[0.08em] text-ink-2 uppercase phone:px-0 phone:text-lg phone:tracking-normal phone:text-ink phone:normal-case">
        {title}
      </h2>
      {related.isPending ? (
        <ul className="flex flex-col gap-2" aria-label="Loading what's next">
          {Array.from({ length: 4 }, (_, n) => (
            <li key={n}>
              <Skeleton className="h-[86px] rounded-2xl" />
            </li>
          ))}
        </ul>
      ) : (
        <ul className="grid gap-2 phone:gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr))]">
          {items.map((pick) => (
            <li key={pick.id} className="flex flex-col gap-1">
              {pick.related && ( // every card has its line, so cards side by side line up
                <span className="px-1 text-[11px] font-semibold text-ink-3 phone:hidden">
                  {LEADS[pick.related]}
                  {pick.kind !== kind && ` · ${KIND_WORDS[pick.kind]}`}
                </span>
              )}
              <PickRow pick={pick} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
