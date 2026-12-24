import { Link, useCanGoBack, useRouter, useRouterState } from "@tanstack/react-router";
import { useEffect, useState, type ReactNode } from "react";

import { useActiveLanguage, useSearchWatcher, useToday, useUpdateSettings } from "../api/hooks";
import { parentOf, TABS } from "../lib/back";
import { usePageBar } from "../state/page";
import { useUi } from "../state/ui";
import { useAudio } from "../state/audio";
import { useSyncProgress } from "../sync/progress";
import { BottomSheet } from "./BottomSheet";
import { Confetti, useGoalCelebration } from "./GoalCelebration";
import { Icon, type IconName } from "./Icon";
import { ImmersionPie } from "./ImmersionPie";
import { Spinner } from "./Suggestions";
import { SyncRingBadge } from "./SyncRing";
import { Button, cx } from "./ui";

const DESTINATIONS: { to: (typeof TABS)[number]; label: string; icon: IconName }[] = [
  { to: "/", label: "Today", icon: "home" },
  { to: "/watch", label: "Watch", icon: "play" },
  { to: "/listen", label: "Listen", icon: "headphones" },
  { to: "/read", label: "Read", icon: "book" },
  { to: "/more", label: "More", icon: "more" },
];

const isTab = (pathname: string) => (TABS as readonly string[]).includes(pathname);

/** The app on a phone: an app bar on top, the page, and five destinations at the bottom. */
export function PhoneShell({ children, notice }: { children: ReactNode; notice?: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const section = useRouterState({ select: (s) => Boolean((s.location.search as { section?: string }).section) });
  const main = isTab(pathname) && !section;
  const playing = useAudio((s) => Boolean(s.item));
  return (
    <div className="min-h-dvh">
      <a href="#main" className="sr-only z-50 rounded-lg bg-accent px-3 py-2 text-accent-ink focus:not-sr-only focus:fixed focus:top-3 focus:left-3">
        Skip to content
      </a>
      <PhoneBar main={main} />
      {notice}
      <main id="main" className={cx("phone-page min-w-0", main ? "with-nav" : "", playing && "with-player")}>
        <div key={pathname} className={main ? "anim-page" : "anim-push"}>
          {children}
        </div>
      </main>
      {main && <PhoneNav />}
    </div>
  );
}

function PhoneBar({ main }: { main: boolean }) {
  const { title, lang, action, hides } = usePageBar();
  const { code } = useActiveLanguage();
  const pool = useSearchWatcher(code).data;
  const syncing = useSyncProgress((s) => s.state !== "idle");
  const [raised, setRaised] = useState(false);
  const [away, setAway] = useState(false);
  useEffect(() => {
    let from = window.scrollY; // where the finger last turned round
    let down = false;
    const onScroll = () => {
      const y = window.scrollY;
      setRaised(y > (main ? 12 : 4));
      if (!hides || y < 80) {
        setAway(false);
        from = y;
        return;
      }
      if (down ? y > from : y < from) from = y; // still going the same way
      if (Math.abs(y - from) < 24) return;
      down = y > from;
      from = y;
      setAway(down);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [main, hides]);
  return (
    <header className={cx("phone-bar sticky top-0 z-30 transition-colors duration-200", raised && "raised", away && "away")}>
      <div className={cx("flex items-center gap-1", (!main || raised) && "h-16", "transition-[height] duration-200", main ? "pr-2 pl-4" : "px-1", main && !raised && "h-[76px]")}>
        {!main && <BackButton />}
        <p aria-hidden="true" lang={lang} className={cx("min-w-0 flex-1 truncate", main ? cx("bar-title text-[30px] font-semibold tracking-tight", raised && "small") : "text-xl font-medium")}>
          {title}
        </p>
        {pool?.searching && (
          <span role="status" aria-label="Finding new content" title="Finding new content" className="grid size-8 place-items-center text-accent">
            <Spinner className="size-4" />
          </span>
        )}
        {syncing && <SyncRingBadge />}
        {action && (
          <button type="button" aria-label={action.label} onClick={action.run} className="press grid size-12 place-items-center rounded-full">
            <Icon name={action.icon} size={26} />
          </button>
        )}
        {main && (
          <>
            <GoalButton />
            <LanguageButton />
          </>
        )}
      </div>
    </header>
  );
}

function BackButton() {
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <button
      type="button"
      aria-label="Back"
      onClick={() => (canGoBack ? router.history.back() : void router.navigate({ to: parentOf(pathname), replace: true }))}
      className="press grid size-12 shrink-0 place-items-center rounded-full"
    >
      <Icon name="back" size={24} />
    </button>
  );
}

/** Today's minutes as a ring; tapping it shows what they were spent on, and is where time away from the app is added. */
function GoalButton() {
  const { code } = useActiveLanguage();
  const today = useToday(code).data;
  const [open, setOpen] = useState(false);
  const openQuickLog = useUi((s) => s.openQuickLog);
  const celebrating = useGoalCelebration(today);
  const done = today?.today_minutes ?? 0;
  const goal = today?.goal_minutes ?? 60;
  const share = Math.min(1, goal > 0 ? done / goal : 0);
  const r = 17;
  const c = 2 * Math.PI * r;
  return (
    <>
      {celebrating && <Confetti />}
      <button type="button" onClick={() => setOpen(true)} aria-label={`Today: ${done} of ${goal} minutes`} className="press relative grid size-12 place-items-center rounded-full">
        <svg width="40" height="40" viewBox="0 0 40 40" aria-hidden="true">
          <circle cx="20" cy="20" r={r} fill="none" stroke="currentColor" strokeOpacity="0.14" strokeWidth="3" />
          <circle cx="20" cy="20" r={r} fill="none" stroke={share >= 1 ? "var(--color-good)" : "var(--accent)"} strokeWidth="3" strokeLinecap="round" strokeDasharray={`${Math.max(share * c, 0.01)} ${c}`} transform="rotate(-90 20 20)" />
        </svg>
        <span aria-hidden="true" className="absolute text-xs font-semibold tabular-nums">{done}</span>
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} label="Today" title={`${done} of ${goal} minutes today`}>
        <div className="flex flex-col gap-5 px-5 pt-1">
          {today?.today_split && <ImmersionPie split={today.today_split} />}
          <div className="flex gap-2">
            <Button
              variant="primary"
              className="flex-1"
              onClick={() => {
                setOpen(false);
                openQuickLog();
              }}
            >
              <Icon name="plus" size={18} /> Log time
            </Button>
            <Link to="/progress" onClick={() => setOpen(false)} className="btn-tonal flex-1">
              Your progress
            </Link>
          </div>
        </div>
      </BottomSheet>
    </>
  );
}

function LanguageButton() {
  const { code, languages } = useActiveLanguage();
  const update = useUpdateSettings();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" aria-label={`Language: ${languages.find((l) => l.code === code)?.name ?? code}. Change`} onClick={() => setOpen(true)} className="press grid size-12 place-items-center rounded-full">
        <span className="grid size-9 place-items-center rounded-full bg-accent text-[13px] font-bold text-accent-ink">{code.toUpperCase()}</span>
      </button>
      <BottomSheet open={open} onClose={() => setOpen(false)} label="Language" title="Language">
        <ul>
          {languages.map((lang) => (
            <li key={lang.code}>
              <button
                type="button"
                aria-current={lang.code === code ? "true" : undefined}
                onClick={() => {
                  setOpen(false);
                  if (lang.code !== code) update.mutate({ active_language: lang.code });
                }}
                className="press flex min-h-16 w-full items-center gap-4 px-5 text-left"
              >
                <span className="grid size-10 place-items-center rounded-full text-sm font-bold" style={{ background: lang.accent_color, color: lang.accent_ink }}>
                  {lang.code.toUpperCase()}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-medium">{lang.name}</span>
                  <span className="block text-sm text-ink-3">{lang.native_name}</span>
                </span>
                {lang.code === code && <Icon name="check" className="text-accent" />}
              </button>
            </li>
          ))}
          <li>
            <Link to="/settings" search={{ section: "languages" } as never} onClick={() => setOpen(false)} className="press flex min-h-16 items-center gap-4 px-5">
              <span className="tonal grid size-10 place-items-center rounded-full">
                <Icon name="plus" size={20} />
              </span>
              <span className="text-base font-medium">Add a language</span>
            </Link>
          </li>
        </ul>
      </BottomSheet>
    </>
  );
}

function PhoneNav() {
  return (
    <nav aria-label="Main" className="phone-nav fixed inset-x-0 bottom-0 z-30">
      <div className="mx-auto flex h-[76px] max-w-xl items-stretch">
        {DESTINATIONS.map((item) => (
          <Link
            key={item.to}
            to={item.to}
            activeOptions={{ exact: true }}
            onClick={(event) => {
              // the tab you're on: back to its top, as in other apps
              if (window.location.pathname === item.to) {
                event.preventDefault();
                window.scrollTo({ top: 0, behavior: "smooth" });
              }
            }}
            className="group flex flex-1 flex-col items-center justify-center gap-1 text-xs font-medium text-ink-2 data-[status=active]:font-semibold data-[status=active]:text-ink"
          >
            <span className="nav-pill">
              <Icon name={item.icon} size={24} />
            </span>
            <span>{item.label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}
