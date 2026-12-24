import { Link } from "@tanstack/react-router";

import { useActiveLanguage, useLevelOverview, useOverview } from "../api/hooks";
import { Icon, type IconName } from "../components/Icon";
import { levelRange } from "../components/LevelGuess";
import { PageHeader } from "../components/PageHeader";
import { RowBody } from "../components/RowList";
import { formatHours } from "../lib/format";

interface Row {
  to: "/words" | "/speak" | "/grammar" | "/manga" | "/downloads" | "/progress" | "/reports" | "/settings" | "/connect" | "/help";
  icon: IconName;
  label: string;
  note: string;
}

/** On a phone: everything that isn't one of the main destinations. */
export function MorePage() {
  const { code, language } = useActiveLanguage();
  const guess = useLevelOverview(code).data?.guess;
  const hours = useOverview().data?.languages.find((l) => l.language === code)?.total_hours;
  const study: Row[] = [
    { to: "/words", icon: "words", label: "Words", note: "What you looked up and saved" },
    { to: "/grammar", icon: "grammar", label: "Grammar", note: "Patterns with real sentences" },
    { to: "/speak", icon: "mic", label: "Speak", note: "The tutor, and shadowing" },
    ...(code === "ja" ? [{ to: "/manga", icon: "manga", label: "Manga", note: "Volumes with a text layer" } as Row] : []),
  ];
  const app: Row[] = [
    { to: "/downloads", icon: "download", label: "Downloads", note: "Saved to use without a connection" },
    { to: "/connect", icon: "sync", label: "Sync", note: "With your computer, a file or a folder" },
    { to: "/settings", icon: "settings", label: "Settings", note: "Languages, goals, new content, backups" },
    { to: "/help", icon: "help", label: "Help", note: "How everything works" },
  ];
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="More" />
      <Link to="/progress" className="press hero-tint flex items-center gap-4 rounded-[24px] p-5">
        <span className="min-w-0 flex-1">
          <span className="block text-sm text-ink-2">Your {language?.name} level</span>
          <span className="mt-0.5 block text-[28px] leading-tight font-semibold">{guess ? levelRange(guess) : "Still working it out"}</span>
          <span className="mt-1 block text-sm text-ink-2">
            {[guess ? "The app's best guess" : null, hours !== undefined ? `${formatHours(hours)} so far` : null].filter(Boolean).join(" · ")}
          </span>
        </span>
        <Icon name="forward" className="text-ink-3" />
      </Link>
      <Rows title="Study" rows={study} from={0} />
      <Rows title="App" rows={app} from={study.length} />
    </div>
  );
}

function Rows({ title, rows, from }: { title: string; rows: Row[]; from: number }) {
  return (
    <section aria-label={title}>
      <h2 className="px-4 pb-2 text-sm font-medium text-accent">{title}</h2>
      <ul className="list-group">
        {rows.map((row, n) => (
          <li key={row.to}>
            <Link to={row.to} className="press flex min-h-[72px] items-center gap-4 px-4">
              <RowBody icon={row.icon} label={row.label} note={row.note} index={from + n} />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
