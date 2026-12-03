import { useOpinion } from "../api/hooks";
import type { Opinion } from "../api/types";
import { useUi } from "../state/ui";
import { Icon } from "./Icon";
import { cx } from "./ui";

const WHAT = { video: "this video", podcast: "this episode", text: "this article" } as const;

/**
 * Thumbs up / thumbs down beside what you're watching, reading or listening to. A like brings more of the same
 * channel, site and topics; a dislike takes it out of the suggestions and brings fewer like it. Click again to undo.
 */
export function OpinionButtons({ id, opinion, kind }: { id: number; opinion: unknown; kind: keyof typeof WHAT }) {
  const set = useOpinion();
  const showToast = useUi((s) => s.showToast);
  const current: Opinion | null = opinion === "like" || opinion === "dislike" ? opinion : null;
  const what = WHAT[kind];

  const choose = (next: Opinion) => {
    const value = current === next ? null : next;
    set.mutate(
      { id, opinion: value },
      {
        onSuccess: () => {
          const undo = { label: "Undo", run: () => set.mutate({ id, opinion: current }) };
          if (value === "like") showToast("Liked: you'll get more like this.", undo);
          else if (value === "dislike") showToast("Disliked: it won't be suggested again, and you'll see fewer like it.", undo);
          else showToast(next === "like" ? "Like taken back." : "Dislike taken back.", undo);
        },
        onError: (error) => showToast(`Couldn't save that: ${error.message}`),
      },
    );
  };

  const button = (which: Opinion) => {
    const on = current === which;
    const label = which === "like" ? `I like ${what}` : `I don't like ${what}`;
    return (
      <button
        type="button"
        aria-pressed={on}
        aria-label={label}
        title={on ? `${which === "like" ? "Liked" : "Disliked"}. Click to take it back` : label}
        onClick={() => choose(which)}
        disabled={set.isPending}
        className={cx(
          "inline-flex min-h-10 min-w-10 items-center justify-center px-2.5 transition disabled:opacity-60",
          on
            ? which === "like"
              ? "anim-pop bg-accent/15 text-accent"
              : "anim-pop bg-rose-400/15 text-rose-300"
            : "text-ink-2 hover:bg-white/8 hover:text-ink",
        )}
      >
        <Icon name={which === "like" ? "thumbUp" : "thumbDown"} size={17} className={on ? "fill-current" : undefined} />
      </button>
    );
  };

  return (
    <div role="group" aria-label={`What you think of ${what}`} className="inline-flex overflow-hidden rounded-xl border border-white/14">
      {button("like")}
      <span aria-hidden="true" className="w-px self-stretch bg-white/14" />
      {button("dislike")}
    </div>
  );
}
