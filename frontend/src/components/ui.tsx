import type { ButtonHTMLAttributes, HTMLAttributes, ImgHTMLAttributes, ReactNode } from "react";
import { useState } from "react";

export const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(" ");

/** "tap" on a touch screen, "click" with a mouse: for instructions in the text. */
export function tapOrClick(capital = false): string {
  const word = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches ? "tap" : "click";
  return capital ? word[0].toUpperCase() + word.slice(1) : word;
}

/** A picture, or `fallback` when there is none or it fails to load (an expired link, or no connection). */
export function Thumb({ src, fallback, ...rest }: { src: string | null | undefined; fallback: ReactNode } & Omit<ImgHTMLAttributes<HTMLImageElement>, "src">) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <>{fallback}</>;
  return <img src={src} alt="" loading="lazy" {...rest} onError={() => setFailed(src)} />;
}

export function Panel({ className, children, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <section className={cx("glass min-w-0 rounded-[20px] p-5 phone:rounded-[24px]", className)} {...rest}>
      {children}
    </section>
  );
}

export function PanelTitle({ id, children, aside }: { id?: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
      <h2 id={id} className="text-[13px] font-semibold tracking-[0.08em] text-ink-2 uppercase phone:text-lg phone:font-semibold phone:tracking-normal phone:text-ink phone:normal-case">
        {children}
      </h2>
      {aside}
    </div>
  );
}

type Tone = "neutral" | "accent" | "good" | "warn";
const TONES: Record<Tone, string> = {
  neutral: "bg-white/8 text-ink-2",
  accent: "bg-accent/15 text-accent",
  good: "bg-emerald-400/15 text-good",
  warn: "bg-orange-400/15 text-warn",
};

export function Chip({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={cx("inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium", TONES[tone], className)}>
      {children}
    </span>
  );
}

type Variant = "primary" | "secondary" | "ghost";
const VARIANTS: Record<Variant, string> = {
  primary: "bg-accent text-accent-ink font-bold hover:brightness-110",
  secondary: "border border-white/16 bg-white/8 text-ink font-semibold hover:bg-white/12",
  ghost: "text-ink-2 font-medium hover:bg-white/8 hover:text-ink",
};

export function Button({
  variant = "secondary",
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant }) {
  return (
    <button
      type={type}
      className={cx(
        "press inline-flex min-h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm transition phone:min-h-12 phone:rounded-full phone:px-6 phone:text-[15px] disabled:cursor-not-allowed disabled:opacity-50",
        VARIANTS[variant],
        className,
      )}
      {...rest}
    />
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cx("shimmer rounded-xl", className)} />;
}

export function ProgressBar({ value, label }: { value: number; label: string }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      className="h-2 overflow-hidden rounded-full bg-white/10"
    >
      <div className="h-full rounded-full bg-accent transition-[width] duration-700 ease-out" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Segmented tabs for switching a page between views. */
export function Tabs<T extends string>({
  value,
  onChange,
  items,
  label,
}: {
  value: T;
  onChange: (value: T) => void;
  items: { value: T; label: string; count?: number | null }[];
  label: string;
}) {
  return (
    <div role="tablist" aria-label={label} className="phone-tabs flex w-fit max-w-full gap-1 overflow-x-auto rounded-2xl border border-white/10 bg-white/[0.04] p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          aria-selected={value === item.value}
          onClick={() => onChange(item.value)}
          className={cx(
            "flex min-h-10 shrink-0 items-center gap-2 rounded-xl px-4 text-sm font-semibold transition",
            value === item.value ? "bg-accent text-accent-ink" : "text-ink-2 hover:bg-white/8 hover:text-ink",
          )}
        >
          {item.label}
          {item.count != null && (
            <span
              className={cx(
                "rounded-full px-1.5 py-px text-[11px] tabular-nums",
                value === item.value ? "bg-black/15" : "bg-white/10 text-ink-3",
              )}
            >
              {item.count.toLocaleString("en")}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/** Something couldn't be loaded: say what and why, with a way to try again (never a loading shape that stays). */
export function LoadError({ what, error, onRetry }: { what: string; error?: Error | null; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-ink-2">
      <span className="min-w-0 flex-1">
        Couldn't load {what}.{error?.message ? ` ${error.message}` : ""}
      </span>
      {onRetry && (
        <Button className="min-h-10 px-3" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
