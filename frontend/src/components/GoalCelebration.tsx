import { type CSSProperties, useEffect, useState } from "react";
import { createPortal } from "react-dom";

import type { TodayStats } from "../api/types";
import { useUi } from "../state/ui";

const PIECES = 90;
const SHOW_MS = 4200;
const COLORS = ["#f5b544", "#34d399", "#60a5fa", "#f472b6", "#a78bfa", "#fb923c"];

const seenKey = (lang: string) => `lingo.goalCelebrated.${lang}`;

/**
 * Today's goal reached (#20): confetti across the screen and a toast, once per language per day. It also shows when
 * the goal was reached elsewhere (on the phone, or before the app was opened), the first time the app sees it that day.
 * With reduced motion asked for, only the toast.
 */
export function useGoalCelebration(today: TodayStats | undefined): boolean {
  const showToast = useUi((s) => s.showToast);
  const [show, setShow] = useState(false);
  const reached = !!today && today.goal_minutes > 0 && today.today_minutes >= today.goal_minutes;
  const lang = today?.language;
  const day = today?.date;
  const goal = today?.goal_minutes;

  useEffect(() => {
    if (!reached || !lang || !day) return;
    try {
      if (window.localStorage.getItem(seenKey(lang)) === day) return;
      window.localStorage.setItem(seenKey(lang), day);
    } catch {
      return; // storage blocked: better no celebration than one on every page
    }
    showToast(`Today's goal reached: ${goal} minutes. Well done!`);
    if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) setShow(true);
  }, [reached, lang, day, goal, showToast]);

  // its own effect: the one above returns early once the day is marked, so a timer there could be cleared for good
  useEffect(() => {
    if (!show) return;
    const timer = window.setTimeout(() => setShow(false), SHOW_MS);
    return () => window.clearTimeout(timer);
  }, [show]);

  return show;
}

/** The confetti: pieces falling from the top, swaying and spinning, gone after a few seconds. Never takes clicks.
 * Rendered on the body: inside the blurred top bar, "fixed" would be relative to the bar, not the screen. */
export function Confetti() {
  const [pieces] = useState(() =>
    Array.from({ length: PIECES }, (_, i) => ({
      left: Math.random() * 100,
      delay: Math.random() * 0.9,
      duration: 2.4 + Math.random() * 1.6,
      drift: (Math.random() - 0.5) * 160,
      spin: (Math.random() < 0.5 ? -1 : 1) * (360 + Math.random() * 540),
      width: 6 + Math.random() * 6,
      round: i % 5 === 0,
      color: COLORS[i % COLORS.length],
    })),
  );
  return createPortal(
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-[60] overflow-hidden">
      {pieces.map((p, i) => (
        <span
          key={i}
          className="confetti-piece"
          style={
            {
              left: `${p.left}%`,
              width: p.width,
              height: p.round ? p.width : p.width * 0.45,
              borderRadius: p.round ? "50%" : 2,
              background: p.color,
              animationDelay: `${p.delay}s`,
              animationDuration: `${p.duration}s`,
              "--drift": `${p.drift}px`,
              "--spin": `${p.spin}deg`,
            } as CSSProperties
          }
        />
      ))}
    </div>,
    document.body,
  );
}
