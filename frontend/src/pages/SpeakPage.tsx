import { PageHeader } from "../components/PageHeader";
import { useEffect, useState } from "react";

import { useActiveLanguage } from "../api/hooks";
import { ShadowStudio } from "../components/speak/ShadowStudio";
import { TutorPanel } from "../components/speak/TutorPanel";
import { cx } from "../components/ui";
import { useShadowTarget } from "../state/shadow";

type Tab = "tutor" | "shadowing";

export function SpeakPage() {
  const { code, language } = useActiveLanguage();
  const target = useShadowTarget((s) => s.clipId);
  const targetItem = useShadowTarget((s) => s.itemId);
  const clear = useShadowTarget((s) => s.clear);
  const [tab, setTab] = useState<Tab>(target !== null || targetItem !== null ? "shadowing" : "tutor");
  const [clip, setClip] = useState<number | null>(target);
  const [item, setItem] = useState<number | null>(targetItem);

  // "Shadow this line" in the player lands here with that clip open; "Shadow this" with the whole video or episode.
  useEffect(() => {
    if (target !== null || targetItem !== null) {
      setTab("shadowing");
      setClip(target);
      setItem(targetItem);
      clear();
    }
  }, [target, targetItem, clear]);

  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Speak" intro={<>Talk with a tutor that stays at your level, or shadow what you watch and listen to, line by line. Both count as speaking time.</>}>
        <div role="tablist" aria-label="Speaking practice" className="glass flex gap-1 rounded-2xl p-1 phone:rounded-full">
          {(["tutor", "shadowing"] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
              className={cx(
                "min-h-12 rounded-xl px-4 text-sm font-semibold transition phone:min-h-11 phone:flex-1 phone:rounded-full",
                tab === key ? "bg-accent text-accent-ink" : "text-ink-2 hover:bg-white/8",
              )}
            >
              {key === "tutor" ? "Tutor" : "Shadowing"}
            </button>
          ))}
        </div>
      </PageHeader>
      <div key={tab} className="anim-fade">
        {tab === "tutor" ? <TutorPanel lang={code} /> : <ShadowStudio key={`${code}:${item ?? ""}`} lang={code} initialClip={clip} initialItem={item} />}
      </div>
      <span className="sr-only">{language?.name}</span>
    </div>
  );
}
