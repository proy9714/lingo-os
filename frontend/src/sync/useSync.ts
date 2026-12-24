import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { mediaUrl, usesLocalCopy } from "../api/client";
import { flush, pending } from "./outbox";
import { checkReachability, isNativeApp, refreshHubs, remoteConfig, usedAlone, useSyncState } from "./remote";

/**
 * On the phone: backups, the shared folder, and syncing with the computer once it's in reach. In the Android app with no laptop paired yet (and not used alone), go to the connect screen.
 */
export function usePhoneSync() {
  const navigate = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });

  // the phone backs itself up while the app is open, whenever one is due (docs/SYNC.md, phase 7); the computer does
  // it in the background itself
  useEffect(() => {
    if (!remoteConfig() && !usedAlone()) return;
    const check = () => void import("../local/phone").then((m) => m.backUp(false)).catch(() => undefined);
    const onVisible = () => document.visibilityState === "visible" && check();
    const first = window.setTimeout(check, 20_000); // after the app has settled
    const timer = window.setInterval(check, 10 * 60_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // a shared folder, if you chose one (docs/SYNC.md, phase 6): when the app opens, every five minutes, and when you
  // leave it, so what you just did reaches the folder; changes that come in make the pages look again
  const qc = useQueryClient();
  useEffect(() => {
    if (!remoteConfig() && !usedAlone()) return;
    const run = () => void import("../local/phone").then((m) => m.syncWithFolder()).catch(() => undefined);
    const onData = () => void qc.invalidateQueries();
    const first = window.setTimeout(run, 3_000);
    const timer = window.setInterval(run, 5 * 60_000);
    document.addEventListener("visibilitychange", run); // coming back, and leaving
    window.addEventListener("lingo:data-changed", onData);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("lingo:data-changed", onData);
    };
  }, [qc]);

  useEffect(() => {
    if (isNativeApp() && !remoteConfig() && !usedAlone() && path !== "/connect") void navigate({ to: "/connect" });
  }, [navigate, path]);

  // the phone's own copy syncs once when the computer comes into reach (local/phone.ts listens for that) and when you
  // tap Sync now; here: look for the computer when the app opens, and send what an older app queued (outbox)
  useEffect(() => {
    if (!remoteConfig()) return;
    useSyncState.getState().set({ pending: pending().length });
    void refreshHubs();
    void checkReachability().then((online) => {
      if (online) void import("../local/phone").then((m) => m.syncNow()).catch(() => undefined);
    });
    const send = () => void flush().catch(() => undefined);
    window.addEventListener("online", send);
    return () => window.removeEventListener("online", send);
  }, []);
}

/** An image or audio address usable on both devices (the phone fetches it through the encrypted channel). */
export function useMediaUrl(path: string): string | undefined {
  const [url, setUrl] = useState<string | undefined>(remoteConfig() || usesLocalCopy() ? undefined : path);
  useEffect(() => {
    if (!remoteConfig() && !usesLocalCopy()) {
      setUrl(path);
      return;
    }
    let live = true;
    setUrl(undefined);
    mediaUrl(path)
      .then((u) => live && setUrl(u))
      .catch(() => live && setUrl(path)); // it fails visibly there (the picture's text), not as an endless blank
    return () => {
      live = false;
    };
  }, [path]);
  return url;
}
