import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";

import { useActiveLanguage, useLanguages, useSearchWatcher, useSettings, useToday, useUpdateSettings, useVoices } from "../api/hooks";
import { onSpeechUnavailable, setSpeechEngine, setSpeechLocales } from "../lib/speech";
import { FirstRun } from "./FirstRun";
import { Confetti, useGoalCelebration } from "./GoalCelebration";
import { PhoneWelcome } from "./PhoneWelcome";
import { useNetwork } from "../sync/network";
import { checkReachability, disconnect, isNativeApp, onPhone, remoteConfig, usedAlone, useSyncState } from "../sync/remote";
import { useSyncProgress } from "../sync/progress";
import { usePhoneSync } from "../sync/useSync";
import { SyncRingBadge } from "./SyncRing";
import { useLookupStore } from "../state/lookup";
import { useTrackerStore } from "../state/tracker";
import { useUi } from "../state/ui";
import { Icon } from "./Icon";
import { ImmersionHover } from "./ImmersionPie";
import { LookupPanel } from "./LookupPanel";
import { MiniPlayer } from "./MiniPlayer";
import { Logo } from "./Logo";
import { navFor } from "./nav";
import { QuickLogModal } from "./QuickLogModal";
import { SearchPill } from "./Suggestions";
import { Toast } from "./Toast";
import { Button, cx } from "./ui";

/** "#f5b443" → "rgb(245 180 67 / 0.18)" */
function tint(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.replace("#", ""), 16);
  return `rgb(${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255} / ${alpha})`;
}

/**
 * First run: the Android app starts by pairing with a computer, or by choosing to use the phone alone (PhoneWelcome);
 * then, with no language yet, by choosing one (FirstRun).
 */
export function AppShell() {
  if (isNativeApp() && !remoteConfig() && !usedAlone()) return <PhoneWelcome />;
  return <SetupGate />;
}

/**
 * Settings and languages are saved on the device, so the app normally opens at once from them and refreshes in the
 * background. Only the very first time (nothing saved yet) does it wait, with a splash, and if the computer
 * can't be reached then, it says so instead of loading forever.
 */
function SetupGate() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const settings = useSettings();
  const languages = useLanguages();
  const failed = settings.isError || languages.isError;
  // the first seconds after `npm run dev` the API is still starting: keep the splash and quietly ask again
  const [grace, setGrace] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setGrace(false), 12_000);
    return () => window.clearTimeout(timer);
  }, []);
  const { refetch: refetchSettings } = settings;
  const { refetch: refetchLanguages } = languages;
  useEffect(() => {
    if (!failed) return;
    const timer = window.setTimeout(() => {
      void refetchSettings();
      void refetchLanguages();
    }, 2_000);
    return () => window.clearTimeout(timer);
  }, [failed, settings.errorUpdatedAt, languages.errorUpdatedAt, refetchSettings, refetchLanguages]);
  if (settings.data && languages.data) {
    return languages.data.length === 0 ? <FirstRun /> : <Shell />;
  }
  // a paired phone that hasn't got your data yet and can't reach the computer can still open what it has saved and
  // the sync screen (to disconnect, pair again, or sync through a file or a folder): they need nothing from it
  if (remoteConfig() && (pathname === "/connect" || pathname === "/downloads")) return <BareShell />;
  if (failed && !grace) {
    return (
      <CantReach
        onRetry={() => {
          void checkReachability().finally(() => {
            void settings.refetch();
            void languages.refetch();
          });
        }}
      />
    );
  }
  return <Splash />;
}

function Splash() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 1500);
    return () => window.clearTimeout(timer);
  }, []);
  return (
    <div className="grid min-h-dvh place-items-center bg-canvas" aria-busy="true">
      <div className="flex flex-col items-center gap-4 text-center">
        <Logo size={56} className="animate-pulse" />
        {slow && <p className="text-sm text-ink-2">{remoteConfig() ? "Connecting to your Lingo OS…" : "Starting Lingo OS…"}</p>}
      </div>
    </div>
  );
}

function CantReach({ onRetry }: { onRetry: () => void }) {
  const phone = Boolean(remoteConfig());
  const checking = useSyncState((s) => s.checking);
  return (
    <div className="grid min-h-dvh place-items-center bg-canvas px-6">
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <Logo size={48} />
        <h1 className="text-lg font-semibold text-ink">{phone ? "Can't reach your Lingo OS" : "Can't reach Lingo OS"}</h1>
        <p className="text-sm text-ink-2">
          {phone
            ? "Your computer is out of reach, and this phone hasn't received your data yet. Connect both to the same Wi-Fi (or Tailscale) once to bring it over, or start on this phone without it and pair again later."
            : "Start it with npm run start (or npm run dev) in the Lingo OS folder. This page picks up by itself once it answers."}
        </p>
        <div className="flex gap-2">
          <Button variant="primary" onClick={onRetry} disabled={checking}>
            {checking ? "Checking…" : "Try again"}
          </Button>
          {phone && (
            <Link to="/downloads" className="rounded-full px-4 py-2 text-sm font-semibold text-ink ring-1 ring-white/15">
              Saved for offline
            </Link>
          )}
        </div>
        {phone && (
          <Button
            variant="secondary"
            onClick={() => {
              disconnect();
              window.location.reload();
            }}
          >
            Use this phone without the computer
          </Button>
        )}
        {phone && (
          <Link to="/connect" className="text-sm font-semibold text-accent hover:underline">
            Sync screen: disconnect, or sync with a file or folder
          </Link>
        )}
      </div>
    </div>
  );
}

/** Just the page, for the few that work before the phone has your data (see SetupGate). */
function BareShell() {
  return (
    <div className="shell-pad relative mx-auto min-h-dvh max-w-3xl">
      <div className="ambient" aria-hidden="true" />
      <Link to="/" className="relative mb-3 inline-flex min-h-11 items-center text-sm font-semibold text-ink-2 hover:text-ink">
        ← Back
      </Link>
      <main id="main" className="relative min-w-0">
        <Outlet />
      </main>
      <Toast />
    </div>
  );
}

/** A thin bar: on a phone, only when it has no internet (its computer being off changes nothing you need to know at the
 * top of every page); in the computer's browser, when Lingo OS itself doesn't answer. */
function OfflineBar() {
  const online = useSyncState((s) => s.online);
  const internet = useNetwork((s) => s.internet);
  const phone = onPhone();
  if (phone ? internet : online !== false) return null;
  return (
    <div role="status" className="bg-orange-400/15 px-4 py-1.5 text-center text-xs font-medium text-warn">
      {phone
        ? "No internet connection. Your texts, words and downloads work; videos and new articles need it."
        : "Can't reach Lingo OS on this computer: showing what's saved in this browser. It reconnects by itself."}
    </div>
  );
}

function Shell() {
  const { code, languages } = useActiveLanguage();
  const active = languages.find((l) => l.code === code);
  const openQuickLog = useUi((s) => s.openQuickLog);
  const lookupOpen = useLookupStore((s) => s.selection !== null);
  const closeLookup = useLookupStore((s) => s.close);
  usePhoneSync();
  const showToast = useUi((s) => s.showToast);
  const engine = useVoices(code).data?.engine;
  useEffect(() => {
    if (engine) setSpeechEngine(engine);
  }, [engine]);
  useEffect(() => onSpeechUnavailable((_lang, reason) => showToast(reason)), [showToast]);
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  useEffect(() => {
    const root = document.documentElement;
    root.dataset.lang = code;
    if (active) {
      // each language tints the app with its own colour
      root.style.setProperty("--accent", active.accent_color);
      root.style.setProperty("--accent-ink", active.accent_ink);
      root.style.setProperty("--glow-1", tint(active.accent_color, 0.2));
    }
    closeLookup(); // a lookup belongs to the language it was opened in
  }, [code, active, closeLookup]);
  useEffect(() => {
    setSpeechLocales(Object.fromEntries(languages.map((l) => [l.code, l.locale])));
  }, [languages]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "l") {
        event.preventDefault();
        openQuickLog();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openQuickLog]);

  return (
    <div className="relative min-h-dvh">
      <div className="ambient" aria-hidden="true" />
      <a
        href="#main"
        className="sr-only z-50 rounded-lg bg-accent px-3 py-2 text-accent-ink focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <div className="shell-pad relative mx-auto flex max-w-[1480px] gap-4">
        <SideRail />
        <div className={cx("flex min-w-0 flex-1 flex-col gap-4 transition-[margin]", lookupOpen && "md:mr-[396px]")}>
          <TopBar />
          <OfflineBar />
          <main id="main" className="min-w-0">
            <div key={pathname} className="anim-page">
              <Outlet />
            </div>
          </main>
        </div>
      </div>
      <BottomNav />
      <MiniPlayer />
      <QuickLogModal />
      <LookupPanel />
      <Toast />
    </div>
  );
}

const railLink =
  "flex w-[72px] flex-col items-center gap-1 rounded-xl py-2.5 text-[11px] font-medium text-ink-2 transition hover:bg-white/6 hover:text-ink data-[status=active]:bg-white/12 data-[status=active]:font-semibold data-[status=active]:text-white data-[status=active]:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.16)]";

function SideRail() {
  const { code } = useActiveLanguage();
  return (
    <nav
      aria-label="Main"
      className="glass sticky top-[calc(var(--inset-top)+1rem)] hidden h-[calc(100dvh-2rem-var(--inset-top))] w-[88px] shrink-0 flex-col items-center gap-1.5 overflow-x-hidden overflow-y-auto rounded-[20px] py-4 [scrollbar-width:none] rail:flex [&::-webkit-scrollbar]:hidden"
    >
      <Link to="/" aria-label="Lingo OS: Today" className="mb-3 rounded-[11px] transition hover:scale-105">
        <Logo size={40} />
      </Link>
      {navFor(code).map((item) => (
        <Link key={item.to} to={item.to} activeOptions={{ exact: item.to === "/" }} className={railLink}>
          <Icon name={item.icon} />
          <span>{item.label}</span>
        </Link>
      ))}
    </nav>
  );
}

/**
 * The phone's menu: more items than fit, so it scrolls sideways. The page you're on is kept in view (also when you
 * arrive by a link elsewhere), and a fade at an edge says there's more that way.
 */
function BottomNav() {
  const { code } = useActiveLanguage();
  const items = navFor(code);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const start = el.scrollLeft <= 2;
    const end = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);
  const placed = useRef(false);
  useEffect(() => {
    const el = scroller.current;
    const active = el?.querySelector<HTMLElement>("[data-status=active]");
    if (el && active) {
      const left = active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2;
      // at once when the app opens on a page further along; a short glide when you move between pages
      el.scrollTo({ left: Math.max(0, left), behavior: placed.current ? "smooth" : "instant" });
      placed.current = true;
    }
    measure();
  }, [pathname, items.length, measure]);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);
  const fade = 28;
  const mask = `linear-gradient(to right, ${edges.start ? "#000" : "transparent"} 0, #000 ${fade}px, #000 calc(100% - ${fade}px), ${edges.end ? "#000" : "transparent"} 100%)`;
  return (
    <nav aria-label="Main" className="bottom-nav fixed z-30 rounded-[22px] p-1.5 rail:hidden">
      <div
        ref={scroller}
        onScroll={measure}
        className="relative flex gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={{ maskImage: mask, WebkitMaskImage: mask }}
      >
        {items.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            activeOptions={{ exact: item.to === "/" }}
            className={cx(railLink, "min-w-[64px] flex-1")}
          >
            <Icon name={item.icon} size={20} />
            <span>{item.label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}

function TopBar() {
  const openQuickLog = useUi((s) => s.openQuickLog);
  const { code } = useActiveLanguage();
  const pool = useSearchWatcher(code);
  return (
    // z-20: the blur makes the bar its own layer, so without a z-index the page below paints over its popups (#17).
    <header className="glass relative z-20 flex flex-wrap items-center gap-2.5 rounded-[18px] p-2.5 md:gap-3 md:p-3">
      <LanguageSwitcher />
      <div className="flex-1" />
      <SearchPill pool={pool.data} />
      <SyncBadge />
      <TimerPill />
      <Button variant="secondary" onClick={openQuickLog} aria-keyshortcuts="Control+L" title="Log offline time (Ctrl+L)">
        <Icon name="plus" size={18} />
        <span>
          Log <span className="hidden sm:inline">time</span>
        </span>
      </Button>
    </header>
  );
}

function LanguageSwitcher() {
  const { code, languages } = useActiveLanguage();
  const update = useUpdateSettings();
  const choose = (next: string) => next !== code && update.mutate({ active_language: next });
  if (languages.length > 4) {
    const active = languages.find((l) => l.code === code);
    return (
      <label className="flex items-center gap-2 rounded-xl bg-black/30 p-1 pr-2">
        <span className="flex h-9 min-w-12 items-center justify-center rounded-[9px] bg-accent px-2 text-[13px] font-bold text-accent-ink">
          {code.toUpperCase()}
        </span>
        <span className="sr-only">Language</span>
        <select
          value={code}
          onChange={(e) => choose(e.target.value)}
          className="min-h-9 max-w-[160px] rounded-lg bg-transparent text-sm font-semibold text-ink outline-none"
          title={active ? `${active.name} · ${active.native_name}` : undefined}
        >
          {languages.map((lang) => (
            <option key={lang.code} value={lang.code} className="bg-surface">
              {lang.name} · {lang.native_name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <div role="group" aria-label="Language" className="flex gap-1 rounded-xl bg-black/30 p-1">
      {languages.map((lang) => {
        const active = lang.code === code;
        return (
          <button
            key={lang.code}
            type="button"
            aria-pressed={active}
            title={`${lang.name} · ${lang.native_name}`}
            onClick={() => choose(lang.code)}
            className={cx(
              "h-9 min-w-12 rounded-[9px] px-2 text-[13px] transition",
              active ? "bg-accent font-bold text-accent-ink" : "font-semibold text-ink-2 hover:bg-white/8 hover:text-ink",
            )}
          >
            {lang.code.toUpperCase()}
          </button>
        );
      })}
      <Link
        to="/settings"
        hash="languages"
        title="Add a language"
        aria-label="Add a language"
        className="flex h-9 w-8 items-center justify-center rounded-[9px] text-ink-3 transition hover:bg-white/8 hover:text-ink"
      >
        <Icon name="plus" size={16} />
      </Link>
    </div>
  );
}

function TimerPill() {
  const { code } = useActiveLanguage();
  const today = useToday(code).data;
  const tracker = useTrackerStore();
  const celebrating = useGoalCelebration(today);
  const done = today ? today.today_minutes : 0;
  const goal = today?.goal_minutes ?? 60;
  const dot = tracker.active
    ? "bg-emerald-400 shadow-[0_0_0_4px_rgb(52_211_153/0.2)]"
    : done >= goal
      ? "bg-emerald-400"
      : done > 0
        ? "bg-accent"
        : "bg-gray-500";
  const mm = String(Math.floor(tracker.seconds / 60)).padStart(2, "0");
  const ss = String(tracker.seconds % 60).padStart(2, "0");
  return (
    <ImmersionHover today={today} align="right">
      {celebrating && <Confetti />}
      <div
        role="status"
        aria-live="off"
        className="flex h-11 cursor-default items-center gap-2 rounded-full border border-white/10 bg-black/30 px-3.5 text-[13px] text-ink-2"
      >
        <span aria-hidden="true" className={cx("size-2 rounded-full", dot)} />
        {tracker.label && (tracker.active || tracker.seconds > 0) && (
          <span className="hidden sm:inline">
            {tracker.label} <strong className="text-ink tabular-nums">{mm}:{ss}</strong> ·
          </span>
        )}
        <span>
          Today <strong className="text-ink">{done}</strong> / {goal} min
        </span>
      </div>
    </ImmersionHover>
  );
}

/** On the phone only: changes an older version left waiting to sync (a sync going on shows as a ring: SyncRingBadge). */
function SyncBadge() {
  const pending = useSyncState((s) => s.pending);
  const progress = useSyncProgress((s) => s.state);
  if (!remoteConfig() || progress !== "idle") return <SyncRingBadge />; // on the computer: a phone syncing with it
  if (pending === 0) return null;
  return (
    <Link
      to="/connect"
      className="rounded-full bg-orange-400/15 px-3 py-1.5 text-xs font-semibold text-warn"
      title="Phone sync"
    >
      {pending} to sync
    </Link>
  );
}
