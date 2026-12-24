// Books and manga kept on this device: how far one being added has got, and deleting one.
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { api, usesLocalCopy } from "../api/client";
import { useContentMutation } from "../api/hooks";
import { useAdding } from "../local/import-progress";
import { BottomSheet } from "./BottomSheet";
import { Button } from "./ui";

/** What's being added now, and how far it is. */
export function AddingProgress() {
  const adding = useAdding();
  if (!adding) return null;
  const percent = adding.done === null ? null : Math.round(adding.done * 100);
  return (
    <div role="status" className="mt-4 w-full text-left">
      <p className="truncate text-sm font-semibold">{adding.name}</p>
      <p className="mt-0.5 text-xs text-ink-3">
        {adding.step}
        {percent !== null && ` · ${percent}%`}
      </p>
      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
        <div className={percent === null ? "h-full w-1/3 animate-pulse rounded-full bg-accent" : "h-full rounded-full bg-accent transition-[width]"} style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** Take a book or volume off this phone, after asking. Nothing on a computer, where files are yours to keep. */
export function DeleteText({ item, back }: { item: { id: number; title: string; type: string }; back: "/read" | "/manga" }) {
  const [asking, setAsking] = useState(false);
  const navigate = useNavigate();
  const remove = useContentMutation(() => api.deleteText(item.id));
  if (!usesLocalCopy() || !["epub", "pdf", "manga_volume"].includes(item.type)) return null;
  const what = item.type === "manga_volume" ? "volume" : item.type === "pdf" ? "PDF" : "book";
  return (
    <>
      <Button variant="ghost" onClick={() => setAsking(true)}>
        Delete
      </Button>
      <BottomSheet open={asking} onClose={() => setAsking(false)} label={`Delete this ${what}`} title={`Delete this ${what}?`}>
        <div className="flex flex-col gap-4 px-5">
          <p className="text-[15px] leading-relaxed text-ink-2">
            “{item.title}” leaves your shelf on all your devices, and its file leaves this phone. The words you learned and the time you read stay. Add the
            file again to go on where you were.
          </p>
          {remove.isError && (
            <p role="alert" className="text-sm text-red-200">
              {remove.error.message}
            </p>
          )}
          <div className="flex flex-col gap-2">
            <Button variant="primary" disabled={remove.isPending} onClick={() => remove.mutate(undefined, { onSuccess: () => void navigate({ to: back, replace: true }) })}>
              {remove.isPending ? "Deleting…" : "Delete"}
            </Button>
            <Button variant="ghost" onClick={() => setAsking(false)}>
              Keep it
            </Button>
          </div>
        </div>
      </BottomSheet>
    </>
  );
}
