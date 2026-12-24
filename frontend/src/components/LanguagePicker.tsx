import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";

import { api } from "../api/client";
import { useAddLanguage, useLanguageCatalog } from "../api/hooks";
import { isNativeApp, usedAlone } from "../sync/remote";
import { CsvFormatHelp, LevelChips } from "./StartingPoint";
import type { CatalogLanguage } from "../api/types";
import { Button, ProgressBar, Skeleton, cx } from "./ui";

function speakers(millions: number): string {
  return millions >= 1000 ? `${(millions / 1000).toFixed(1)} billion` : `${millions} million`;
}

/**
 * Every language Lingo OS can teach, most spoken first. Pick one, choose its regional variety, and it downloads what
 * it needs (a language model and a dictionary) in the background, showing progress until it's ready.
 */
export function LanguagePicker({ onlyNew = false, compact = false }: { onlyNew?: boolean; compact?: boolean }) {
  const catalog = useLanguageCatalog();
  const [open, setOpen] = useState<string | null>(null);
  if (catalog.isPending) return <Skeleton className="h-72 rounded-2xl" />;
  if (catalog.isError) return <p role="alert" className="text-sm text-red-200">Could not load the languages: {catalog.error.message}</p>;
  const items = catalog.data.filter((l) => !onlyNew || !l.added || l.installing);
  return (
    <ul className={cx("list-group grid gap-2.5", compact ? "" : "[grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))]")}>
      {items.map((lang, n) => (
        <li key={lang.code} className="anim-in" style={{ "--i": n } as React.CSSProperties}>
          <LanguageCard lang={lang} open={open === lang.code} onOpen={() => setOpen(open === lang.code ? null : lang.code)} />
        </li>
      ))}
    </ul>
  );
}

function LanguageCard({ lang, open, onOpen }: { lang: CatalogLanguage; open: boolean; onOpen: () => void }) {
  const add = useAddLanguage();
  const qc = useQueryClient();
  const [variant, setVariant] = useState(lang.variant);
  const [level, setLevel] = useState<string | null>(null);
  const [hours, setHours] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const hoursValue = Number(hours.replace(",", "."));
  const hoursValid = hours.trim() === "" || (Number.isFinite(hoursValue) && hoursValue >= 0 && hoursValue <= 20000);
  const addIt = () =>
    add.mutate(
      { code: lang.code, variant },
      {
        // the language exists now (hidden while it downloads): store where you start, then import your history
        onSuccess: async () => {
          try {
            if (level) await api.setLanguageLevel(lang.code, level);
            if (hours.trim() && hoursValue > 0) await api.setLanguageBaseline(lang.code, hoursValue);
            if (file) await api.importHistory(lang.code, file);
          } catch (error) {
            setStartError(error instanceof Error ? error.message : "Couldn't save your starting point");
          }
          for (const key of [["starting-point"], ["import-history"], ["level"], ["today"], ["overview"]]) void qc.invalidateQueries({ queryKey: key });
        },
      },
    );
  const failed = lang.install?.status === "failed";
  return (
    <div
      className={cx(
        "flex h-full flex-col gap-3 rounded-2xl border p-4 transition phone:rounded-none phone:border-0 phone:px-4 phone:py-3",
        (lang.added && !lang.installing) || !lang.available ? "border-white/8 bg-white/[0.02] opacity-60" : "border-white/10 bg-white/[0.045] hover:border-white/20",
        open && "border-white/25 bg-white/[0.07]",
      )}
      style={{ boxShadow: open || lang.installing ? `inset 3px 0 0 ${lang.accent}` : undefined }}
    >
      <button
        type="button"
        onClick={onOpen}
        disabled={!lang.available || lang.added || lang.installing}
        aria-expanded={open}
        className="press flex items-start justify-between gap-3 text-left disabled:cursor-default phone:min-h-12 phone:items-center"
      >
        <span aria-hidden="true" lang={lang.code} className="row-tile hidden text-xl font-bold phone:grid" style={{ "--tile": lang.accent } as React.CSSProperties}>
          {[...lang.native_name][0]}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-lg font-bold phone:text-base phone:font-medium phone:!text-ink" style={{ color: lang.accent }} lang={lang.code} dir={lang.direction}>
            {lang.native_name}
          </span>
          <span className="block text-sm font-semibold text-ink phone:inline phone:font-normal phone:text-ink-3">{lang.name}</span>
          <span className="hidden text-sm text-ink-3 phone:inline"> · </span>
          <span className="mt-0.5 block text-xs text-ink-3 phone:inline phone:text-sm">≈ {speakers(lang.speakers_millions)} speakers</span>
        </span>
        <span className="shrink-0 text-xs font-semibold text-ink-3">
          {lang.installing ? "" : lang.added ? "Added" : !lang.available ? "Coming soon" : lang.download_mb ? `${lang.download_mb} MB` : "Ready"}
        </span>
      </button>

      {lang.installing && (
        <div role="status">
          <ProgressBar value={lang.install?.progress ?? 0} label={`Setting up ${lang.name}`} />
          <p className="mt-1.5 truncate text-xs text-ink-3">{String(lang.install?.result?.message ?? `Setting up ${lang.name}…`)}</p>
        </div>
      )}
      {startError && <p role="alert" className="text-xs text-red-200">{startError}</p>}
      {failed && !lang.installing && (
        <p role="alert" className="text-xs text-red-200">
          The download didn't finish ({lang.install?.error ?? "network error"}). Try again.
        </p>
      )}

      {open && !lang.added && !lang.installing && (
        <div className="anim-fade flex flex-col gap-3">
          {lang.variants.length > 1 && (
            <fieldset className="flex flex-col gap-1.5">
              <legend className="mb-1 text-xs font-medium text-ink-2">Which variety?</legend>
              {lang.variants.map((v) => (
                <label key={v.id} className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name={`variant-${lang.code}`}
                    checked={variant === v.id}
                    onChange={() => setVariant(v.id)}
                    className="size-4 accent-[var(--accent)]"
                  />
                  {v.label}
                </label>
              ))}
              <span className="text-xs text-ink-3">Sets the voices and where videos and articles come from. You can change it later.</span>
            </fieldset>
          )}
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-ink-2">Your level today</span>
            <LevelChips lang={lang.code} value={level} onChange={(id) => setLevel(id === level ? null : id)} />
            <span className="text-xs text-ink-3">Choose it now: it's asked once. After this the app works your level out from what you're comfortable with.</span>
          </div>
          <label className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-2">
            Hours you've already spent on {lang.name} (optional)
            <input
              inputMode="decimal"
              value={hours}
              onChange={(e) => setHours(e.target.value)}
              placeholder="0"
              className="min-h-9 w-24 rounded-lg border border-white/14 bg-surface px-2 text-right text-sm tabular-nums text-ink"
            />
          </label>
          {/* the import goes through a computer: not on a phone (docs/PEERS.md, phase B brings a picker there) */}
          {!isNativeApp() && !usedAlone() && (
            <div className="flex flex-col gap-1.5">
              <label className="flex flex-wrap items-center gap-2 text-xs font-medium text-ink-2">
                History CSV (optional)
                <input
                  type="file"
                  accept=".csv,.tsv,.txt,text/csv"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  className="max-w-full text-xs text-ink-3 file:mr-2 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-1.5 file:text-ink"
                />
              </label>
              <CsvFormatHelp />
            </div>
          )}
          <Button
            variant="primary"
            disabled={add.isPending || !hoursValid}
            onClick={addIt}
            style={{ background: lang.accent, color: lang.accent_ink }}
          >
            {lang.download_mb ? `Add ${lang.name} · download ${lang.download_mb} MB` : `Add ${lang.name}`}
          </Button>
          {add.isError && <p role="alert" className="text-xs text-red-200">{add.error.message}</p>}
        </div>
      )}
    </div>
  );
}
