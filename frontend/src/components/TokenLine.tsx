import { Fragment, useEffect, useRef, useState } from "react";

import type { AnnotatedToken, TokenStatus } from "../api/types";
import { useFurigana, withFurigana } from "../lib/furigana";
import { holdToSelect } from "../lib/holdSelect";
import { phraseOf } from "../lib/phrase";
import { useLookupStore } from "../state/lookup";
import { cx } from "./ui";

const PAPER: Record<TokenStatus, string> = {
  none: "",
  likely: "",
  known: "",
  ignored: "",
  new: "bg-amber-200/80 shadow-[inset_0_-2px_0_#b8700f]",
  learning: "bg-sky-200/90",
  familiar: "shadow-[inset_0_-1px_0_rgb(80_72_60/0.7)]",
};

const DARK: Record<TokenStatus, string> = {
  none: "",
  likely: "",
  known: "",
  ignored: "",
  new: "bg-amber-300/20 text-amber-100 shadow-[inset_0_-2px_0_#f5b443]",
  learning: "bg-sky-400/25 text-sky-100",
  familiar: "shadow-[inset_0_-1px_0_rgb(255_255_255/0.5)]",
};

interface Props {
  lang: string;
  text: string;
  tokens: AnnotatedToken[];
  sentence: string;
  locator?: string;
  contentItemId?: number;
  theme?: "paper" | "dark";
  onWordClick?: () => void;
}

/**
 * One line of text whose words open the lookup. They're inline (a real <button> is a box of its own, and the full stop
 * after it could wrap onto the next line). On a touch screen, holding a word and dragging picks a phrase.
 */
export function TokenLine({ lang, text, tokens, sentence, locator, contentItemId, theme = "paper", onWordClick }: Props) {
  const select = useLookupStore((s) => s.select);
  const selected = useLookupStore((s) => s.selection);
  const classes = theme === "dark" ? DARK : PAPER;
  const furigana = useFurigana();
  const [range, setRange] = useState<[number, number] | null>(null);
  const root = useRef<HTMLSpanElement>(null);

  const open = (from: number, to = from) => {
    const token = phraseOf(text, tokens, from, to);
    if (!token) return;
    onWordClick?.();
    select({ lang, token, surface: text.slice(token.start, token.end), sentence, locator, contentItemId, line: { text, tokens } });
  };
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    if (!root.current) return;
    return holdToSelect(root.current, () => ({ onRange: setRange, onPick: (from, to) => latest.current(from, to) }));
  }, []);

  const here = selected?.lang === lang && selected.sentence === sentence && selected.locator === locator ? selected.token : null;
  let cursor = 0;
  return (
    <span lang={lang} ref={root}>
      {tokens.map((token, index) => {
        const gap = text.slice(cursor, token.start);
        cursor = token.end;
        const content = text.slice(token.start, token.end);
        if (!token.word) {
          return (
            <Fragment key={index}>
              {gap}
              {content}
            </Fragment>
          );
        }
        const isSelected = here !== null && token.start >= here.start && token.end <= here.end;
        const held = range !== null && index >= Math.min(...range) && index <= Math.max(...range);
        return (
          <Fragment key={index}>
            {gap}
            <span
              role="button"
              tabIndex={0}
              data-word={index}
              onClick={(event) => {
                event.stopPropagation();
                if (window.getSelection()?.isCollapsed === false) return; // text was marked with the mouse, to copy it
                open(index);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                open(index);
              }}
              className={cx(
                "cursor-pointer rounded-[4px] box-decoration-clone px-[1px] py-[0.18em] text-inherit transition-colors phone:select-none",
                theme === "dark" ? "hover:bg-white/12" : "hover:bg-black/10",
                classes[token.status],
                held && (theme === "dark" ? "bg-accent/50" : "bg-amber-400/70"),
                isSelected && (theme === "dark" ? "outline-2 outline-offset-1 outline-white" : "outline-2 outline-offset-1 outline-[#1f1d1a]"),
              )}
              aria-label={`${content}: look up${token.status === "new" ? " (new word)" : ""}`}
              // the lookup sheet keeps this word in sight on a phone (LookupPanel)
              data-lookup-word={isSelected ? "" : undefined}
            >
              {withFurigana(token, content, furigana)}
            </span>
          </Fragment>
        );
      })}
      {text.slice(cursor)}
    </span>
  );
}
