import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { mediaUrl } from "../api/client";
import { flush, pending } from "./outbox";
import { isNativeApp, refreshHubs, remoteConfig, usedAlone, useSyncState } from "./remote";

/**
 * On the phone: send queued changes when the app opens, comes back to the foreground, gets a connection, and every
 * two minutes. In the Android app with no laptop paired yet (and not used alone), go to the connect screen.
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

  useEffect(() => {
    if (!remoteConfig()) return;
    useSyncState.getState().set({ pending: pending().length });
    void refreshHubs();
    const run = () => {
      void flush().catch(() => undefined);
      void import("../local/phone").then((m) => m.syncNow()).catch(() => undefined); // the phone's own copy
    };
    const onVisible = () => document.visibilityState === "visible" && run();
    run();
    window.addEventListener("online", run);
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(run, 120_000);
    return () => {
      window.removeEventListener("online", run);
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, []);
}

/** An image or audio address usable on both devices (the phone fetches it through the encrypted channel). */
export function useMediaUrl(path: string): string | undefined {
  const [url, setUrl] = useState<string | undefined>(remoteConfig() ? undefined : path);
  useEffect(() => {
    if (!remoteConfig()) {
      setUrl(path);
      return;
    }
    let live = true;
    setUrl(undefined);
    mediaUrl(path)
      .then((u) => live && setUrl(u))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [path]);
  return url;
}
