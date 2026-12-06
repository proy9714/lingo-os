import { useId, useRef, useState, type ReactNode } from "react";

import type { TodayStats } from "../api/types";
import { cx } from "./ui";

/**
 * Today's immersion time by kind, as a small donut that shows when you hover the time (or tap it, on a phone).
 * Colours: the first three categorical slots, which stay apart for every kind of colour vision on the dark surface
 * (checked with the dataviz validator); "other" is a recessive grey, and the legend names each with its minutes.
 */
const KINDS = [
  { key: "watching", label: "Watching", color: "#338ced" },
  { key: "reading", label: "Reading", color: "#e76624" },
  { key: "podcasts", label: "Podcasts", color: "#00a888" },
  { key: "other", label: "Other (tutor, speaking, classes…)", color: "#5b6273" },
] as const;

const mins = (seconds: number) => Math.round(seconds / 60);

export function ImmersionPie({ split }: { split: NonNullable<TodayStats["today_split"]> }) {
  const parts = KINDS.map((k) => ({ ...k, seconds: split[k.key] ?? 0 })).filter((p) => p.key !== "other" || p.seconds > 0);
  const total = parts.reduce((n, p) => n + p.seconds, 0);
  const size = 76;
  const r = 30;
  const stroke = 12;
  const c = 2 * Math.PI * r;
  const shown = parts.filter((p) => p.seconds > 0);
  const gap = shown.length > 1 ? 2 : 0; // a surface-coloured gap between segments
  let at = 0;
  return (
    <div className="flex items-center gap-3.5">
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={describe(parts, total)} className="shrink-0">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgb(255 255 255 / 0.08)" strokeWidth={stroke} />
        {total > 0 &&
          shown.map((p) => {
            const length = (p.seconds / total) * c;
            const segment = (
              <circle
                key={p.key}
                cx={size / 2}
                cy={size / 2}
                r={r}
                fill="none"
                stroke={p.color}
                strokeWidth={stroke}
                strokeDasharray={`${Math.max(length - gap, 0.5)} ${c}`}
                strokeDashoffset={-at}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
              >
                <title>{`${p.label}: ${mins(p.seconds)} min`}</title>
              </circle>
            );
            at += length;
            return segment;
          })}
        <text x="50%" y="47%" textAnchor="middle" className="fill-ink text-[15px] font-bold">
          {mins(total)}
        </text>
        <text x="50%" y="64%" textAnchor="middle" className="fill-ink-3 text-[9px]">
          min
        </text>
      </svg>
      <ul className="flex min-w-0 flex-col gap-1 text-xs">
        {parts.map((p) => (
          <li key={p.key} className="flex items-center gap-2 whitespace-nowrap">
            <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[3px]" style={{ background: p.color }} />
            <span className="text-ink-2">{p.label.replace(/ \(.*\)$/, "")}</span>
            <span className="ml-auto pl-3 font-semibold tabular-nums text-ink">{mins(p.seconds)} min</span>
            <span className="w-9 text-right tabular-nums text-ink-3">{total ? `${Math.round((p.seconds / total) * 100)}%` : ""}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function describe(parts: { label: string; seconds: number }[], total: number): string {
  if (!total) return "Nothing tracked yet today";
  return `Today: ${parts.map((p) => `${p.label} ${mins(p.seconds)} minutes`).join(", ")}`;
}

const CARD_WIDTH = 290;

/**
 * Wraps the immersion time: hovering it (or focusing it, or tapping it on a phone) shows the pie in a small card below.
 * `align`: which edge of the time the card lines up with.
 */
export function ImmersionHover({ today, children, align = "left", className }: { today: TodayStats | undefined; children: ReactNode; align?: "left" | "right"; className?: string }) {
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  // the preferred edge, unless the card would then run off the screen (on a phone the time can sit at either side)
  const [side, setSide] = useState(align);
  const place = () => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    const width = Math.min(CARD_WIDTH, window.innerWidth - 32);
    if (align === "right") setSide(box.right - width < 8 ? "left" : "right");
    else setSide(box.left + width > window.innerWidth - 8 ? "right" : "left");
  };
  const split = today?.today_split;
  if (!split) return <div className={className}>{children}</div>;
  return (
    <div
      ref={ref}
      tabIndex={0}
      className={cx("group relative outline-none", className)}
      aria-describedby={id}
      onMouseEnter={place}
      onFocus={place}
      onTouchStart={place}
    >
      {children}
      <div
        id={id}
        role="tooltip"
        className={cx(
          "pointer-events-none invisible absolute top-full z-40 mt-2 w-[290px] max-w-[calc(100vw-2rem)] translate-y-1 rounded-2xl border border-white/12 bg-[#111726] p-3.5 opacity-0 shadow-xl shadow-black/50 transition duration-150",
          "group-hover:visible group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:visible group-focus-within:translate-y-0 group-focus-within:opacity-100",
          side === "right" ? "right-0" : "left-0",
        )}
      >
        <p className="mb-2.5 text-xs font-semibold text-ink-2">Today's immersion</p>
        <ImmersionPie split={split} />
        {today && Object.values(split).every((s) => !s) && <p className="mt-2 text-xs text-ink-3">Nothing tracked yet today.</p>}
      </div>
    </div>
  );
}
