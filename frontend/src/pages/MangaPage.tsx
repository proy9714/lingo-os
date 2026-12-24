import { PageHeader } from "../components/PageHeader";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { api, mangaImage, usesLocalCopy } from "../api/client";
import { useActiveLanguage, useContentList, useContentMutation, useMangaInbox, useUpdateSettings } from "../api/hooks";
import type { ContentItem, MangaScanResult } from "../api/types";
import { Button, Chip, Panel, PanelTitle, Skeleton, tapOrClick } from "../components/ui";
import { AddingProgress } from "../components/OwnFiles";
import { useCounting } from "../local/import-progress";
import { useMediaUrl } from "../sync/useSync";

const CATALOG_URL = "https://catalog.mokuro.moe";

/** Manga reading (mokuro OCR) is for Japanese; other languages get a pointer to switch. */
export function MangaPage() {
  const { code, languages } = useActiveLanguage();
  const update = useUpdateSettings();
  if (code === "ja") return <MangaLibrary />;
  const hasJapanese = languages.some((l) => l.code === "ja");
  return (
    <Panel className="mt-1">
      <PanelTitle>Manga is for Japanese</PanelTitle>
      <p className="max-w-2xl text-sm text-ink-2">
        Manga reading uses mokuro's Japanese text recognition, so it's available while Japanese is your active language.
      </p>
      <div className="mt-4">
        {hasJapanese ? (
          <Button variant="primary" onClick={() => update.mutate({ active_language: "ja" })}>
            Switch to Japanese
          </Button>
        ) : (
          <Link to="/settings" hash="languages" className="text-sm font-semibold text-accent hover:underline">
            Add Japanese in Settings →
          </Link>
        )}
      </div>
    </Panel>
  );
}

function MangaLibrary() {
  const { code } = useActiveLanguage();
  const list = useContentList(code, "", "manga");
  const inbox = useMangaInbox();
  const scan = useContentMutation(() => api.mangaScan());
  const upload = useContentMutation((files: File[]) => api.mangaUpload(code, files));
  const fileInput = useRef<HTMLInputElement>(null);
  const [last, setLast] = useState<MangaScanResult | null>(null);

  const here = usesLocalCopy(); // this phone adds volumes itself: there's no inbox folder on it

  // Anything dropped into the inbox shows up when you open this page.
  useEffect(() => {
    if (here) return;
    scan.mutate(undefined, { onSuccess: (result) => result.results.length > 0 && setLast(result) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const report = upload.data ?? last;
  return (
    <div className="flex flex-col gap-4">
      <PageHeader title="Manga" intro={<>Read manga with a text layer over the speech bubbles (mokuro format).{" "}
          {tapOrClick() === "tap" ? "Tap a bubble to see its text, then tap a word" : "Hover a bubble to see its text, click a word"} to look it up.</>} />

      {/* on a phone your volumes come first, and how to add more after them */}
      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr))] phone:order-2">
        <Panel aria-labelledby="t-add-manga">
          <PanelTitle id="t-add-manga">Add volumes</PanelTitle>
          {here ? (
            <p className="text-sm leading-relaxed text-ink-2">
              Choose a <code>.zip</code> or <code>.cbz</code> of the volume with its <code>.mokuro</code> file inside. Or choose the page pictures and the{" "}
              <code>.mokuro</code> file together. It's kept on this phone, so it opens offline.
            </p>
          ) : (
          <ol className="flex list-decimal flex-col gap-2 pl-5 text-sm leading-relaxed text-ink-2">
            <li>
              Drop volumes into the inbox folder:
              <code className="mt-1 block overflow-x-auto rounded-lg bg-black/40 px-2 py-1.5 text-xs whitespace-nowrap text-ink">
                {inbox.data?.folder ?? "data\\inbox\\manga"}
              </code>
              A <code>.mokuro</code> file with its image folder, a folder of page images, or a <code>.zip</code>/
              <code>.cbz</code>.
            </li>
            <li>
              They're imported when you open this page or press Scan. Volumes move into your library folder and zips into{" "}
              <code>_imported</code>; nothing is deleted.
            </li>
          </ol>
          )}
          <div className="mt-4 flex flex-wrap gap-2">
            {!here && (
              <Button variant="primary" disabled={scan.isPending} onClick={() => scan.mutate(undefined, { onSuccess: setLast })}>
                {scan.isPending ? "Scanning…" : "Scan the inbox"}
              </Button>
            )}
            <Button variant={here ? "primary" : "secondary"} disabled={upload.isPending} onClick={() => fileInput.current?.click()}>
              {upload.isPending ? "Adding…" : here ? "Choose files" : "Upload a .zip / .cbz"}
            </Button>
            <input
              ref={fileInput}
              type="file"
              // (a phone's file picker doesn't know .mokuro and would grey it out)
              accept={here ? undefined : ".zip,.cbz,application/zip"}
              multiple={here}
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                if (files.length) upload.mutate(files);
                e.target.value = "";
              }}
            />
          </div>
          {upload.isPending && <AddingProgress />}
          {(scan.error ?? upload.error) && (
            <p role="alert" className="mt-3 text-sm text-red-200">
              {(scan.error ?? upload.error)?.message}
            </p>
          )}
          {report && (
            <ul className="mt-3 flex flex-col gap-1 text-sm">
              {report.results.length === 0 ? (
                <li className="text-ink-3">{here ? "Nothing was added." : "Nothing new in the inbox."}</li>
              ) : (
                report.results.map((r, i) => (
                  <li key={`${r.title}-${i}`} className="text-ink-2">
                    <span className="text-ink">{r.title}</span>: {r.status}
                    {r.item_id !== undefined && (
                      <>
                        {" · "}
                        <Link to="/manga/$itemId" params={{ itemId: String(r.item_id) }} className="text-accent underline">
                          open
                        </Link>
                      </>
                    )}
                  </li>
                ))
              )}
            </ul>
          )}
        </Panel>

        <Panel aria-labelledby="t-bunko">
          <PanelTitle id="t-bunko">Mokuro Bunko catalog</PanelTitle>
          <p className="text-sm leading-relaxed text-ink-2">
            Find manga that already has mokuro OCR. Open the catalog in your browser and sign in with your own account. If it
            offers a download, {here ? "save the volume on this phone, then choose it here" : "save the volume into the inbox folder"} and it lands on your shelf
            with its text, coverage score and place in the series.
          </p>
          <a
            href={CATALOG_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-xl border border-white/16 bg-white/8 px-4 text-sm font-semibold hover:bg-white/12"
          >
            Open catalog.mokuro.moe ↗
          </a>
          <p className="mt-3 text-xs text-ink-3">
            Lingo OS never crawls or downloads from the site by itself: its robots.txt asks automated tools to stay out.
          </p>
          {inbox.data && !inbox.data.ocr_available && (
            <p className="mt-2 text-xs text-ink-3">
              Volumes without a .mokuro file can be read as images; their text appears once mokuro has processed them.
            </p>
          )}
        </Panel>
      </div>

      <section aria-labelledby="t-manga-shelf" className="flex flex-col gap-3 phone:order-1">
        <h2 id="t-manga-shelf" className="px-1 text-lg font-bold">
          Your volumes {list.data && <span className="text-sm font-medium text-ink-3">· {list.data.total}</span>}
        </h2>
        {list.isPending ? (
          <Skeleton className="h-64 rounded-[20px]" />
        ) : list.isError ? (
          <Panel role="alert">Could not load your manga: {list.error.message}</Panel>
        ) : list.data.items.length === 0 ? (
          <Panel>
            <p className="text-sm text-ink-2">No volumes yet.</p>
          </Panel>
        ) : (
          <ul className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(min(46%,170px),1fr))]">
            {list.data.items.map((item) => (
              <VolumeCard key={item.id} item={item} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function VolumeCard({ item }: { item: ContentItem }) {
  const noText = item.analysis_status === "no_text";
  const counted = useCounting().get(item.id);
  return (
    <li>
      <Link
        to="/manga/$itemId"
        params={{ itemId: String(item.id) }}
        className="glass flex h-full flex-col overflow-hidden rounded-2xl transition hover:bg-white/10"
      >
        <div className="relative aspect-[2/3] bg-black/40">
          <Cover id={item.id} />
          {item.progress > 0.02 && item.status !== "finished" && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-black/50">
              <div className="h-full bg-accent" style={{ width: `${item.progress * 100}%` }} />
            </div>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-2 p-3">
          <div className="line-clamp-2 text-sm leading-snug font-semibold">{item.title}</div>
          <div className="text-xs text-ink-3">{item.page_count ? `${item.page_count} pages` : ""}</div>
          <div className="mt-auto flex flex-wrap gap-1.5">
            {noText ? (
              <Chip className="px-2 py-0.5 text-[11px]">images only</Chip>
            ) : item.coverage !== null ? (
              <Chip tone="accent" className="px-2 py-0.5 text-[11px]">
                ≈ {Math.round(item.coverage * 100)}% known
              </Chip>
            ) : (
              <Chip className="px-2 py-0.5 text-[11px]">{counted ? `counting words ${Math.round(counted * 100)}%` : "analysing…"}</Chip>
            )}
            {item.status === "finished" && (
              <Chip tone="good" className="px-2 py-0.5 text-[11px]">
                finished
              </Chip>
            )}
          </div>
        </div>
      </Link>
    </li>
  );
}

function Cover({ id }: { id: number }) {
  const src = useMediaUrl(mangaImage(id, 1));
  return src ? <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" /> : null;
}
