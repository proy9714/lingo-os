// × on a suggestion: it goes at once, with Undo and Why? in the message; Why? opens the reasons (DismissReasons.tsx).
import { useDismiss, useUndoDismiss } from "../api/hooks";
import type { UpNextPick } from "../api/types";
import { useUi } from "../state/ui";

/** Hide a card. (What follows hangs on the promise, not on mutate()'s own callbacks: those are dropped once the card has
 * left the list, which is the first thing that happens.) */
export function useHide(pick: UpNextPick) {
  const dismiss = useDismiss();
  const undo = useUndoDismiss();
  const showToast = useUi((s) => s.showToast);
  const askWhy = useUi((s) => s.askWhy);
  const hide = () =>
    dismiss.mutateAsync({ id: pick.id }).then(
      (answer) =>
        showToast("Hidden. You won't see it again.", { label: "Undo", run: () => undo.mutate(pick.id) }, null, {
          label: "Why?",
          run: () => askWhy({ id: pick.id, title: pick.title, kind: pick.kind, about: answer.about ?? null }),
        }),
      (error: Error) => showToast(`Couldn't hide it: ${error.message}`),
    );
  return { hide, busy: dismiss.isPending };
}
