import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef } from "react";

import { api } from "../api/client";
import type { ContentItem } from "../api/types";
import { forget } from "./stableOrder";
import { isNativeApp } from "../sync/remote";
import { useTrackerStore } from "../state/tracker";

const HEARTBEAT_EVERY = 15;
const MOST_AT_ONCE = 30;

interface TrackerOptions {
  lang: string;
  activity: "video" | "audio" | "podcast" | "reading" | "article" | "manga" | "tutor" | "shadowing";
  label: string;
  contentItemId?: number;
  /** True while you are actually immersed: media playing, page being read… */
  active: boolean;
  /** Listening: in the phone app it also counts with the screen off or another app in front. */
  background?: boolean;
  position?: () => number | undefined;
  duration?: () => number | undefined;
}

/**
 * Counts seconds only while `active` and the tab is visible (or it's listening, in the phone app), and sends a heartbeat every 15 s.
 * The API merges heartbeats into one session; nothing is counted while paused.
 */
export function useTracker({ lang, activity, label, contentItemId, active, background = false, position, duration }: TrackerOptions) {
  const session = useMemo(() => crypto.randomUUID(), [lang, contentItemId]);
  const pending = useRef(0);
  const total = useRef(0);
  const activeRef = useRef(active);
  const backgroundRef = useRef(background);
  const positionRef = useRef(position);
  const durationRef = useRef(duration);
  const qc = useQueryClient();
  const setTracker = useTrackerStore((s) => s.set);

  activeRef.current = active;
  backgroundRef.current = background && isNativeApp();
  positionRef.current = position;
  durationRef.current = duration;

  useEffect(() => {
    let at: { pos: number; dur?: number } | null = null; // where it was while it played: a player being put away says 0
    let tried = 0; // a heartbeat that failed isn't sent again every second
    const due = () => Date.now() - tried >= HEARTBEAT_EVERY * 1000 - 500;
    const send = () => {
      if (pending.current <= 0) return;
      tried = Date.now();
      // the API takes at most this much at once; the rest goes with the next one
      const seconds = Math.min(pending.current, MOST_AT_ONCE);
      pending.current -= seconds;
      const pos = at?.pos;
      const dur = at?.dur;
      void api
        .heartbeat({
          lang,
          activity,
          session,
          seconds,
          content_item_id: contentItemId,
          position_ms: pos !== undefined ? Math.round(pos) : undefined,
          duration_ms: dur ? Math.round(dur) : undefined,
        })
        .then(() => {
          if (contentItemId && total.current >= 60) forget(contentItemId); // no longer new to you: off every list
          // opened again soon, it goes on from here, not from where it was when this page first asked
          if (contentItemId && pos !== undefined) {
            qc.setQueryData<ContentItem>(["content-item", contentItemId], (kept) => kept && { ...kept, position_ref: `ms:${Math.round(pos)}`, progress: dur ? Math.min(1, pos / dur) : kept.progress });
          }
          void qc.invalidateQueries({ queryKey: ["today"] });
          if (pending.current >= HEARTBEAT_EVERY) send(); // more had gathered while the phone slept
        })
        .catch(() => {
          pending.current += seconds; // try again with the next heartbeat
        });
    };
    let last = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const visible = document.visibilityState === "visible";
      // Android slows the timers of an app that isn't in front: the clock says how long it was
      const passed = visible && !backgroundRef.current ? 1 : Math.max(1, Math.min(90, Math.round((now - last) / 1000)));
      last = now;
      const counting = activeRef.current && (visible || backgroundRef.current);
      setTracker({ active: counting, label, seconds: total.current });
      if (!counting) {
        if (pending.current > 0 && due()) send();
        return;
      }
      const pos = positionRef.current?.();
      if (pos) at = { pos, dur: durationRef.current?.() || at?.dur };
      pending.current += passed;
      total.current += passed;
      if (pending.current >= HEARTBEAT_EVERY && due()) send();
    }, 1000);
    return () => {
      window.clearInterval(timer);
      while (pending.current > 0) send(); // all of it, as much at once as the API takes
      void api.stopSession(session).catch(() => undefined);
      setTracker({ active: false, label: "", seconds: 0 });
    };
  }, [lang, activity, label, contentItemId, session, qc, setTracker]);
}
