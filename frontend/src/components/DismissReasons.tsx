import { useDismiss, useUndoDismiss } from "../api/hooks";
import type { DismissReason } from "../api/types";
import { displayTitle } from "../lib/nav";
import { formatsName, lower, subjectName } from "../lib/topics";
import { useUi } from "../state/ui";
import { BottomSheet, SheetAction } from "./BottomSheet";
import type { IconName } from "./Icon";

/** Why you hid something, so the suggestions know what to do with others like it. It's hidden either way. */
export function DismissReasons() {
  const asked = useUi((s) => s.why);
  const close = useUi((s) => s.closeWhy);
  const showToast = useUi((s) => s.showToast);
  const dismiss = useDismiss();
  const undo = useUndoDismiss();
  if (!asked) return null;
  const { about, kind } = asked;
  const done = kind === "video" ? "watched it" : kind === "podcast" ? "heard it" : "read it";
  const source = kind === "video" ? "channel" : kind === "podcast" ? "show" : "site or author";
  const reasons: { reason: DismissReason; icon: IconName; text: string; note: string; said: string }[] = [];
  if (about?.channel) {
    reasons.push({ reason: "channel", icon: "hide", text: `Never suggest ${about.channel}`, note: `Nothing from this ${source} any more`, said: `${about.channel} won't be suggested any more.` });
  }
  if (about?.subject) {
    const name = lower(subjectName(about.subject));
    reasons.push({ reason: "subject", icon: "sparkle", text: `Less about ${name}`, note: "In every list and language", said: `You'll see less about ${name}.` });
  }
  if (about?.format) {
    const name = lower(formatsName(about.format));
    reasons.push({ reason: "format", icon: "playlist", text: about.format === "news" ? "Less news" : `Fewer ${name}`, note: "In every list and language", said: `You'll see ${about.format === "news" ? "less" : "fewer"} ${name}.` });
  }
  reasons.push(
    { reason: "hard", icon: "gauge", text: "It looks too hard", note: "Suggestions get a little easier", said: "Noted: a little easier from now on." },
    { reason: "easy", icon: "chart", text: "It looks too easy", note: "Suggestions get a little harder", said: "Noted: a little harder from now on." },
    { reason: "seen", icon: "check", text: `I've already ${done}`, note: "It joins your history", said: "Added to your history." },
  );
  const say = (reason: DismissReason, said: string) => {
    close();
    void dismiss.mutateAsync({ id: asked.id, reason }).then(
      () => showToast(said, { label: "Undo", run: () => undo.mutate(asked.id) }),
      (error: Error) => showToast(`Couldn't save that: ${error.message}`),
    );
  };
  return (
    <BottomSheet
      open
      onClose={close}
      label="Why not this?"
      title={
        <>
          Why not this?
          <span className="mt-1 line-clamp-1 block text-sm font-normal text-ink-3">{displayTitle(asked.title)}</span>
        </>
      }
    >
      {reasons.map((r) => (
        <SheetAction key={r.reason} icon={r.icon} note={r.note} onClick={() => say(r.reason, r.said)}>
          {r.text}
        </SheetAction>
      ))}
      <p className="px-6 pt-3 text-[13px] text-ink-3">You can change what you said at any time in Settings → Your interests.</p>
    </BottomSheet>
  );
}
