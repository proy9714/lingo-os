import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { syncApi } from "../api/client";
import type { SyncActivity } from "../api/types";
import { useSyncProgress, type SyncProgress } from "../sync/progress";
import { isNativeApp, remoteConfig, usedAlone, useSyncState } from "../sync/remote";
import { Button, cx } from "./ui";

/**
 * A round progress ring for a sync between the phone and the computer: how far along it is, about how long is left,
 * and a tick once it's over and the two can be parted. The phone shows its own sync; the computer shows a phone's.
 */
export function Ring({ fraction, state, size = 28, stroke = 3 }: { fraction: number; state: SyncProgress["state"]; size?: number; stroke?: number }) {
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const color = state === "done" ? "var(--color-good)" : state === "interrupted" ? "var(--color-warn)" : "var(--accent)";
  const shown = state === "done" ? 1 : fraction;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true" className="shrink-0">
      <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="currentColor" strokeOpacity={0.15} strokeWidth={stroke} />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.max(0.02, Math.min(1, shown)))}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        style={{ transition: "stroke-dashoffset 300ms ease-out" }}
        className={cx(state === "syncing" && shown < 0.03 && "animate-pulse")}
      />
      {state === "done" && size >= 40 && (
        <path
          d={`M ${size * 0.32} ${size * 0.52} L ${size * 0.45} ${size * 0.64} L ${size * 0.69} ${size * 0.38}`}
          fill="none"
          stroke={color}
          strokeWidth={stroke}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

export const percent = (fraction: number) => `${Math.floor(Math.min(1, fraction) * 100)}%`;

export function timeLeft(seconds: number | null): string {
  if (seconds === null) return "working out the time left…";
  if (seconds < 5) return "a few seconds left";
  if (seconds < 60) return `about ${Math.round(seconds / 5) * 5} s left`;
  return `about ${Math.round(seconds / 60)} min left`;
}

type PhoneSync = SyncActivity["syncs"][number];

const phaseName: Record<string, string> = { receiving: "Receiving", sending: "Sending", packs: "Word lists" };

/** One line saying where a sync is. */
export function describe(p: Pick<SyncProgress, "state" | "fraction" | "phase" | "secondsLeft">): string {
  if (p.state === "done") return "Sync finished: you can disconnect.";
  if (p.state === "interrupted") return "Sync cut off: what arrived is kept, and the rest comes next time.";
  return `${phaseName[p.phase] ?? "Syncing"} ${percent(p.fraction)} · ${timeLeft(p.secondsLeft)}. Keep the devices connected.`;
}

/** The ring as a little badge for the top bar: on the phone its own sync, on the computer a phone's. */
export function SyncRingBadge() {
  if (remoteConfig()) return <PhoneBadge />;
  return isNativeApp() || usedAlone() ? null : <ComputerBadge />;
}

function useTick(active: boolean) {
  // the time left is worked out again every second, also while a long page is on its way
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setTick((t) => t + 1), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
}

function PhoneBadge() {
  const p = useSyncProgress();
  if (p.state === "idle") return null;
  return <Badge to="/connect" state={p.state} fraction={p.fraction} label={badgeLabel(p.state, p.fraction)} title={describe(p)} />;
}

const badgeLabel = (state: SyncProgress["state"], fraction: number) =>
  state === "done" ? "Synced" : state === "interrupted" ? "Sync cut off" : `Syncing ${percent(fraction)}`;

function Badge({ to, state, fraction, label, title }: { to: "/connect" | "/settings"; state: SyncProgress["state"]; fraction: number; label: string; title: string }) {
  return (
    <Link
      to={to}
      role="status"
      aria-live="polite"
      title={title}
      className={cx(
        "flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold phone:size-10 phone:justify-center phone:bg-transparent phone:p-0",
        state === "done" ? "bg-emerald-400/15 text-good" : state === "interrupted" ? "bg-orange-400/15 text-warn" : "bg-white/5 text-ink",
      )}
    >
      <Ring fraction={fraction} state={state} size={18} stroke={2.5} />
      <span className="tabular-nums phone:sr-only">{label}</span>
    </Link>
  );
}

/** A phone syncing with this computer, as the computer's listener sees it (polled while the app is open). */
export function usePhoneActivity(): PhoneSync | null {
  const query = useQuery({
    queryKey: ["sync-activity"],
    queryFn: syncApi.activity,
    refetchInterval: (q) => (q.state.data?.syncs.some((s) => s.state === "syncing") ? 1000 : 4000),
    refetchIntervalInBackground: false,
    retry: false,
  });
  const syncs = query.data?.syncs ?? [];
  return syncs.find((s) => s.state === "syncing") ?? syncs[0] ?? null;
}

function ComputerBadge() {
  const s = usePhoneActivity();
  if (!s) return null;
  const state = s.state === "syncing" ? "syncing" : s.state === "done" ? "done" : "interrupted";
  const label = state === "syncing" ? `${s.name} ${percent(s.fraction)}` : state === "done" ? `${s.name} synced` : `${s.name}: sync cut off`;
  return <Badge to="/settings" state={state} fraction={s.fraction} label={label} title={describeActivity(s)} />;
}

export function describeActivity(s: PhoneSync): string {
  if (s.state === "done") return `${s.name} finished syncing: you can disconnect it.`;
  if (s.state === "interrupted") return `${s.name} stopped answering mid-sync. It carries on with what it has; the rest comes next time.`;
  return `${s.name} is syncing: ${percent(s.fraction)}, ${timeLeft(s.seconds_left)}. Keep it connected.`;
}

/** The big ring with Sync now, for the phone's Settings and its sync screen. */
export function PhoneSyncCard({ compact = false }: { compact?: boolean }) {
  const p = useSyncProgress();
  const online = useSyncState((s) => s.online);
  const lastSync = useSyncState((s) => s.lastSync);
  const [error, setError] = useState<string | null>(null);
  useTick(p.state === "syncing");
  const run = async () => {
    setError(null);
    try {
      const { checkReachability } = await import("../sync/remote");
      if (!(await checkReachability())) {
        setError("Your computer isn't in reach. Connect to the same Wi-Fi (or Tailscale), then try again. The phone keeps working meanwhile.");
        return;
      }
      await import("../local/phone").then((m) => m.syncNow());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't sync.");
    }
  };
  const syncing = p.state === "syncing";
  return (
    <div className={cx("flex items-center gap-4", compact ? "" : "well rounded-2xl p-4")}>
      <div className="relative grid place-items-center">
        <Ring fraction={p.state === "idle" ? 0 : p.fraction} state={p.state === "idle" ? "syncing" : p.state} size={64} stroke={5} />
        {(syncing || p.state === "interrupted") && (
          <span className="absolute text-xs font-bold tabular-nums text-ink">{percent(p.fraction)}</span>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5 text-sm">
        <p className={cx("font-semibold", p.state === "done" ? "text-good" : p.state === "interrupted" ? "text-warn" : "text-ink")} aria-live="polite">
          {p.state === "idle"
            ? online === false
              ? "Computer out of reach: the phone works on its own."
              : "Not syncing."
            : describe({ ...p, secondsLeft: p.state === "syncing" ? liveLeft(p) : p.secondsLeft })}
        </p>
        <p className="text-xs text-ink-3">
          Syncs once when your computer comes into reach, and whenever you tap Sync now.
          {lastSync && ` Last finished ${new Date(lastSync).toLocaleTimeString()}.`}
        </p>
        {error && <p className="text-xs text-warn">{error}</p>}
        <div>
          <Button variant="primary" onClick={() => void run()} disabled={syncing}>
            {syncing ? "Syncing…" : "Sync now"}
          </Button>
        </div>
      </div>
    </div>
  );
}

/** The estimate, kept moving between pages (a long page would otherwise freeze it). */
function liveLeft(p: SyncProgress): number | null {
  if (p.secondsLeft === null || p.fraction <= 0) return p.secondsLeft;
  const elapsed = (Date.now() - p.startedAt) / 1000;
  const projected = Math.round((elapsed / p.fraction) * (1 - p.fraction));
  return Math.max(1, Math.max(p.secondsLeft - 1, projected));
}

/** On the computer, in Settings → Phone: the ring while a phone syncs. */
export function ComputerSyncStatus() {
  const s = usePhoneActivity();
  if (!s) return null;
  const state = s.state === "syncing" ? "syncing" : s.state === "done" ? "done" : "interrupted";
  return (
    <div className="well flex items-center gap-3 rounded-xl px-3 py-2" role="status" aria-live="polite">
      <div className="relative grid place-items-center">
        <Ring fraction={s.fraction} state={state} size={44} stroke={4} />
        {state !== "done" && <span className="absolute text-[10px] font-bold tabular-nums">{percent(s.fraction)}</span>}
      </div>
      <p className={cx("text-sm", state === "done" ? "text-good" : state === "interrupted" ? "text-warn" : "text-ink")}>{describeActivity(s)}</p>
    </div>
  );
}
