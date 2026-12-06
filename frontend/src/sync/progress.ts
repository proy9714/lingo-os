// How far along a sync between this phone and the computer is, for the round progress ring: so you can see that a
// sync is going on, about how long it has left, and when it's safe to part the two devices.
import { create } from "zustand";

export type SyncPhase = "receiving" | "sending" | "packs" | "";

export interface SyncProgress {
  /** "idle": nothing to show; "syncing": going on now; "done": finished, safe to disconnect; "interrupted": cut off */
  state: "idle" | "syncing" | "done" | "interrupted";
  fraction: number; // 0..1
  phase: SyncPhase;
  startedAt: number;
  /** an estimate, once enough is done to make one */
  secondsLeft: number | null;
  endedAt: number | null;
  error: string | null;
}

const IDLE: SyncProgress = { state: "idle", fraction: 0, phase: "", startedAt: 0, secondsLeft: null, endedAt: null, error: null };

export const useSyncProgress = create<SyncProgress>(() => IDLE);

/** Time left from the rate so far: nothing until there's enough to go on. */
export function estimateLeft(fraction: number, startedAt: number, now = Date.now()): number | null {
  const elapsed = (now - startedAt) / 1000;
  if (fraction < 0.03 || elapsed < 1.5) return null;
  if (fraction >= 1) return 0;
  return Math.max(1, Math.round((elapsed / fraction) * (1 - fraction)));
}

export function beginProgress() {
  useSyncProgress.setState({ ...IDLE, state: "syncing", startedAt: Date.now() });
}

export function setProgress(fraction: number, phase: SyncPhase) {
  const s = useSyncProgress.getState();
  if (s.state !== "syncing") return;
  const f = Math.max(s.fraction, Math.min(1, fraction)); // never goes backwards
  useSyncProgress.setState({ fraction: f, phase, secondsLeft: estimateLeft(f, s.startedAt) });
}

let hideTimer: number | null = null;

export function endProgress(ok: boolean, error: string | null = null) {
  const s = useSyncProgress.getState();
  if (s.state !== "syncing") return;
  useSyncProgress.setState({
    state: ok ? "done" : "interrupted", fraction: ok ? 1 : s.fraction, secondsLeft: ok ? 0 : null, endedAt: Date.now(), error,
  });
  if (hideTimer !== null) window.clearTimeout(hideTimer);
  // the "safe to disconnect" tick stays a while; an interrupted sync says so a little longer
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    if (useSyncProgress.getState().state !== "syncing") useSyncProgress.setState(IDLE);
  }, ok ? 15_000 : 20_000);
}

/** The computer never answered: nothing happened, so there's nothing to show. */
export function cancelProgress() {
  if (useSyncProgress.getState().state === "syncing") useSyncProgress.setState(IDLE);
}

/** What the phone tells the computer with each request, so it can show the same ring. */
export function progressMessage() {
  const s = useSyncProgress.getState();
  return { fraction: Math.round(s.fraction * 1000) / 1000, phase: s.phase, seconds_left: s.secondsLeft };
}
