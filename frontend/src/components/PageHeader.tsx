import type { ReactNode } from "react";

import { usePhoneLayout } from "../lib/layout";
import { type PageAction, usePageTitle } from "../state/page";

/**
 * A page's title. On a computer: a big heading with a line about the page. On a phone the title is in the app bar, and
 * only what you can do here (`children`) takes room on the page, or none when it's one thing (`action`): an icon in the bar.
 */
export function PageHeader({ title, intro, children, titleLang, action }: { title: string; intro?: ReactNode; children?: ReactNode; titleLang?: string; action?: PageAction }) {
  const phone = usePhoneLayout();
  usePageTitle(title, titleLang, action);
  if (phone) {
    return (
      <>
        <h1 lang={titleLang} className="sr-only">{title}</h1>
        {children && !action && <div className="flex flex-wrap items-center gap-2">{children}</div>}
      </>
    );
  }
  return (
    <header className="flex flex-wrap items-end justify-between gap-3 px-1 pt-1">
      <div>
        <h1 lang={titleLang} className="text-[28px] font-bold tracking-tight md:text-[34px]">{title}</h1>
        {intro && <div className="mt-1.5 max-w-3xl text-sm leading-relaxed text-ink-2">{intro}</div>}
      </div>
      {children && <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </header>
  );
}
