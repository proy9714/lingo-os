import { Link } from "@tanstack/react-router";

import { useTaste } from "../api/hooks";
import type { TasteSummary } from "../api/types";
import { formatsName, lower, subjectName } from "../lib/topics";
import { Chip, Panel, PanelTitle, Skeleton } from "./ui";

const KIND_NAMES = { video: "Videos", podcast: "Podcasts", reading: "Reading", manga: "Manga" } as const;
const KIND_TONES = { video: "bg-accent", podcast: "bg-emerald-400", reading: "bg-sky-400", manga: "bg-fuchsia-400" } as const;

/** Where your time went lately, per kind of content: Today's short list gives each kind places in proportion. */
function KindMix({ kinds }: { kinds: NonNullable<TasteSummary["kinds"]> }) {
  return (
    <div>
      <h3 className="mb-1.5 text-xs font-semibold text-ink-3">Your time lately</h3>
      <div className="flex h-2 overflow-hidden rounded-full bg-white/8" aria-hidden="true">
        {kinds.map((k) => (
          <div key={k.kind} className={KIND_TONES[k.kind]} style={{ width: `${Math.max(1.5, k.share * 100)}%` }} />
        ))}
      </div>
      <p className="mt-1.5 text-xs text-ink-2">
        {kinds.map((k) => `${KIND_NAMES[k.kind]} ${k.share >= 0.01 ? Math.round(k.share * 100) : "<1"}%`).join(" · ")}
        <span className="text-ink-3"> · Today's picks follow this mix, with room for the rest</span>
      </p>
    </div>
  );
}

/** What the suggestions have learned from you: channels and topics you enjoy, and your calibrated level. */
export function TasteCard({ lang }: { lang: string }) {
  const query = useTaste(lang);
  const taste = query.data;
  if (query.isError && !taste) return null;
  if (!taste) return <Skeleton className="h-[300px] rounded-[20px]" />;
  const listening = taste.calibration.listening;
  const reading = taste.calibration.reading;
  return (
    <Panel aria-labelledby="t-taste">
      <PanelTitle id="t-taste" aside={<Chip>{taste.signals} {taste.signals === 1 ? "signal" : "signals"}</Chip>}>
        What your suggestions learned
      </PanelTitle>
      {taste.signals === 0 ? (
        <p className="text-sm text-ink-2">
          Watch and read a few things: what you finish, come back to or skip teaches the suggestions what you like.
        </p>
      ) : (
        <div className="flex flex-col gap-3 text-sm">
          {taste.channels.length > 0 && (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-3">More of</h3>
              <div className="flex flex-wrap gap-1.5">
                {taste.channels.slice(0, 6).map((c) => (
                  <Chip key={c.name} tone="good" className="text-[11px]">
                    {c.name}
                  </Chip>
                ))}
              </div>
            </div>
          )}
          {(taste.subjects?.length ?? 0) > 0 && (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-3">Subjects you take to</h3>
              <p className="text-ink-2">
                {taste.subjects!.map((s) => subjectName(s.subject)).join(" · ")}
                {(taste.fewer_subjects?.length ?? 0) > 0 && <span className="text-ink-3"> · less {taste.fewer_subjects!.map((s) => lower(subjectName(s.subject))).join(", ")}</span>}
              </p>
            </div>
          )}
          {taste.topics.length > 0 && (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-3">Words from what you enjoy</h3>
              <p lang={lang} className="text-ink-2">
                {taste.topics.slice(0, 10).join(" · ")}
              </p>
            </div>
          )}
          {(taste.lately?.length ?? 0) > 0 && (
            <div>
              <h3 className="mb-1.5 text-xs font-semibold text-ink-3">Lately</h3>
              <p lang={lang} className="text-ink-2">
                {taste.lately!.slice(0, 8).join(" · ")}
              </p>
            </div>
          )}
          {(taste.kinds?.length ?? 0) > 0 && <KindMix kinds={taste.kinds!} />}
          {((taste.formats?.length ?? 0) > 0 || taste.native_share !== undefined) && (
            <p className="text-xs text-ink-3">
              {(taste.formats?.length ?? 0) > 0 && `You finish: ${taste.formats!.map((f) => lower(formatsName(f.format))).join(", ")}. `}
              {(taste.fewer_formats?.length ?? 0) > 0 && `Less often: ${taste.fewer_formats!.map((f) => lower(formatsName(f.format))).join(", ")}. `}
              {taste.native_share !== undefined &&
                `Your lists aim for about ${Math.round(taste.native_share * 100)}% made for native speakers`}
              {taste.explore_every ? `, and one place in ${taste.explore_every} for something new to try.` : "."}
            </p>
          )}
          {(taste.less_of.length > 0 || taste.lengths.length > 0) && (
            <p className="text-xs text-ink-3">
              {taste.lengths.length > 0 && `You usually finish: ${taste.lengths.map((l) => l.bucket).join(", ")}. `}
              {taste.less_of.length > 0 && `Less of: ${taste.less_of.map((c) => c.name).join(", ")}.`}
            </p>
          )}
        </div>
      )}
      <div className="mt-4 grid grid-cols-2 gap-2 text-sm">
        <div className="well rounded-xl p-3">
          <div className="text-xs text-ink-3">"Just right" for videos</div>
          <div className="mt-1 font-semibold">≈ {Math.round(listening.ideal * 100)}% known</div>
          <div className="text-[11px] text-ink-3">{listening.ratings ? `from ${listening.ratings} rating${listening.ratings === 1 ? "" : "s"}` : "default: rate videos to tune"}</div>
        </div>
        <div className="well rounded-xl p-3">
          <div className="text-xs text-ink-3">"Just right" for reading</div>
          <div className="mt-1 font-semibold">≈ {Math.round(reading.ideal * 100)}% known</div>
          <div className="text-[11px] text-ink-3">{reading.ratings ? `from ${reading.ratings} rating${reading.ratings === 1 ? "" : "s"}` : "default: rate texts to tune"}</div>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm font-semibold text-accent">
        <Link to="/settings" hash="interests" className="inline-flex min-h-10 items-center hover:underline">
          Tell it what you like →
        </Link>
        <Link to="/watch" className="inline-flex min-h-10 items-center hover:underline">
          Rate videos you've watched →
        </Link>
      </div>
    </Panel>
  );
}
