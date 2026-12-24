import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import { api } from "../api/client";
import { useActiveLanguage, useContentMutation, useUpdateSettings } from "../api/hooks";
import type { Shared } from "../lib/shared";
import { useShared } from "../sync/share-in";
import { BottomSheet } from "./BottomSheet";
import { Button, cx } from "./ui";

const WHAT: Record<Shared["kind"], { title: string; go: string; busy: string }> = {
  video: { title: "Watch this video here?", go: "Add and watch", busy: "Adding the video…" },
  playlist: { title: "Open this playlist here?", go: "Open the playlist", busy: "Opening…" },
  channel: { title: "Open this channel here?", go: "Open the channel", busy: "Opening…" },
  article: { title: "Read this page here?", go: "Add and read", busy: "Getting the text…" },
  text: { title: "Read this text here?", go: "Add and read", busy: "Adding the text…" },
};

/** Something another app shared with this one: which language it's in, then it's added and opened. */
export function ShareSheet() {
  const shared = useShared((s) => s.shared);
  const { code, languages } = useActiveLanguage();
  const settings = useUpdateSettings();
  const navigate = useNavigate();
  // (a share can open the app: the language you're in is known a moment later)
  const [picked, setLang] = useState<string | null>(null);
  const lang = picked ?? code;
  const latest = useRef(shared);
  latest.current = shared;
  const close = () => useShared.setState({ shared: null });

  const add = useContentMutation(async ({ what, to }: { what: Shared; to: string }) => {
    if (what.kind === "video") return { page: "/watch/$itemId", id: (await api.addYouTube(to, what.url)).id, what } as const;
    if (what.kind === "article") return { page: "/read/$itemId", id: (await api.addArticle(to, what.url)).id, what } as const;
    if (what.kind === "text") return { page: "/read/$itemId", id: (await api.addText(to, what.title, what.text)).id, what } as const;
    return { page: "list", id: what.kind === "playlist" ? what.id : (await api.openList(to, what.url)).playlist_id, what } as const;
  });
  const go = useMutation({
    mutationFn: async (what: Shared) => {
      if (lang !== code) await settings.mutateAsync({ active_language: lang });
      return add.mutateAsync({ what, to: lang });
    },
    onSuccess: (done) => {
      if (latest.current !== done.what) return; // closed, or something else was shared meanwhile
      close();
      if (done.page === "list") void navigate({ to: "/watch/playlist/$playlistId", params: { playlistId: done.id } });
      else void navigate({ to: done.page, params: { itemId: String(done.id) } });
    },
  });
  const { reset } = go;
  useEffect(() => {
    if (!shared) return;
    setLang(null);
    reset();
    // a new share starts from the language you're in
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shared]);

  const words = shared && WHAT[shared.kind];
  return (
    <BottomSheet open={shared !== null} onClose={close} label="Shared with Lingo OS" title={words?.title}>
      {shared && words && (
        <div className="flex flex-col gap-4 px-5">
          <p className="well line-clamp-3 rounded-2xl px-4 py-3 text-sm break-words text-ink-2">{shared.kind === "text" ? shared.text.slice(0, 400) : shared.url}</p>
          {languages.length > 1 && (
            <div role="group" aria-label="Its language" className="flex flex-wrap gap-2">
              {languages.map((l) => (
                <button
                  key={l.code}
                  type="button"
                  aria-pressed={lang === l.code}
                  disabled={go.isPending}
                  onClick={() => setLang(l.code)}
                  className={cx("press min-h-11 rounded-full px-4 text-sm font-semibold", lang === l.code ? "bg-accent/20 text-accent" : "border border-white/14 text-ink-2")}
                >
                  {l.name}
                </button>
              ))}
            </div>
          )}
          {go.isError && (
            <p role="alert" className="text-sm text-red-200">
              {go.error.message}
            </p>
          )}
          <Button variant="primary" disabled={go.isPending || !lang} onClick={() => go.mutate(shared)}>
            {go.isPending ? words.busy : go.isError ? "Try again" : words.go}
          </Button>
        </div>
      )}
    </BottomSheet>
  );
}
