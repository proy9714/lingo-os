import { Fragment, useEffect, useState, type ReactNode } from "react";

import {
  useActiveLanguage,
  useCountFlag,
  useImportTracker,
  useSystemStatus,
  useTrackerFlags,
  useUpdateSettings,
} from "../api/hooks";
import type { TrackerImportSummary } from "../api/types";
import { LoadError, Button, Chip, Panel, PanelTitle, Skeleton, cx } from "../components/ui";
import { formatDay, formatMinutes } from "../lib/format";
import { useUi } from "../state/ui";
import { AiPanel } from "../components/AiPanel";
import { BackupsPanel } from "../components/BackupsPanel";
import { isNativeApp, remoteConfig, usedAlone } from "../sync/remote";
import { PhoneSyncCard } from "../components/SyncRing";
import { Link, useNavigate, useRouterState, useSearch } from "@tanstack/react-router";
import { Icon, type IconName } from "../components/Icon";
import { PageHeader } from "../components/PageHeader";
import { usePhoneLayout } from "../lib/layout";
import { PhonePanel } from "../components/PhonePanel";
import { SourcesPanel } from "../components/SourcesPanel";
import { InterestsPanel } from "../components/Interests";
import { LanguagesPanel } from "../components/LanguagesPanel";
import { DictionariesPanel } from "../components/DictionariesPanel";
import { StartingPointPanel } from "../components/StartingPoint";
import { VoicesPanel } from "../components/VoicesPanel";
import { WhisperPanel } from "../components/Whisper";

export function SettingsPage() {
  // a phone used on its own has no computer behind it: the computer's panels (tracker folder, AI keys, voices,
  // transcription, system checks) could only fail there, so they come with pairing
  const alone = usedAlone();
  const phone = isNativeApp() || Boolean(remoteConfig()) || alone;
  const narrow = usePhoneLayout();
  const sections: Section[] = [
    { id: "languages", icon: "language", label: "Languages", note: "Add, remove or reorder", panel: <LanguagesPanel /> },
    { id: "level", icon: "chart", label: "Your level", note: "The app's best guess", panel: <ActiveStartingPoint /> },
    { id: "interests", icon: "heart", label: "Your interests", note: "What to suggest more, less or never", panel: <ActiveInterests /> },
    { id: "goals", icon: "target", label: "Daily goals", note: "Minutes a day for each language", panel: <GoalsPanel /> },
    { id: "content", icon: "sparkle", label: "New content", note: "Where videos and articles come from", panel: <SourcesSection /> },
    ...(phone ? [{ id: "dictionaries", icon: "book", label: "Dictionaries", note: "Kept on this phone for looking words up", panel: <DictionariesPanel /> } as Section] : []),
    ...(alone
      ? []
      : ([
          { id: "ai", icon: "chip", label: "AI explanations", note: "Which AI explains words and sentences", panel: <AiPanel /> },
          { id: "voices", icon: "volume", label: "Voices", note: "How words and sentences sound", panel: <VoicesPanel /> },
          ...(isNativeApp() ? [] : [{ id: "whisper", icon: "mic", label: "Transcription", note: "Transcripts made on your computer", panel: <WhisperPanel /> }]),
          { id: "tracker", icon: "download", label: "Immersion Tracker", note: "Your earlier history", panel: <TrackerPanel /> },
        ] as Section[])),
    { id: "sync", icon: "sync", label: phone ? "Sync with a computer" : "Phone", note: "Keep both up to date", panel: remoteConfig() ? <PhoneSyncPanel /> : alone ? <PairLaterPanel /> : <PhonePanel /> },
    { id: "backups", icon: "cloud", label: "Backups", note: "Copies of your data", panel: <BackupsPanel /> },
    ...(alone ? [] : [{ id: "system", icon: "settings", label: "System", note: "What your computer can do", panel: <SystemPanel /> } as Section]),
  ];
  if (narrow) return <PhoneSettings sections={sections} />;
  const order = ["languages", "dictionaries", "level", "interests", "goals", "tracker", "ai", "voices", "whisper", "content", "system", "sync", "backups"];
  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Settings"
        intro={
          alone
            ? "Your languages, dictionaries, goals, new content and backups on this phone."
            : "Your languages, goals, voices, your Immersion Tracker history, AI explanations, and what your computer can do."
        }
      />
      <div className="grid gap-4 [grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr))]">
        {order.map((id) => {
          const section = sections.find((s) => s.id === id);
          return section ? <Fragment key={id}>{section.panel}</Fragment> : null;
        })}
      </div>
    </div>
  );
}

interface Section {
  id: string;
  icon: IconName;
  label: string;
  note: string;
  panel: ReactNode;
}

// links from elsewhere in the app name a panel by its place on the desktop page (#start): on a phone it's a screen
const HASHES: Record<string, string> = { start: "level", interests: "interests", languages: "languages", ai: "ai", "t-whisper": "whisper" };

/** Settings on a phone: a list, and a screen for each. */
function PhoneSettings({ sections }: { sections: Section[] }) {
  const search = useSearch({ strict: false }) as { section?: string };
  const hash = useRouterState({ select: (s) => s.location.hash });
  const navigate = useNavigate();
  const wanted = HASHES[hash];
  useEffect(() => {
    if (wanted) void navigate({ to: "/settings", search: { section: wanted } as never, hash: "", replace: true });
  }, [wanted, navigate]);
  const open = sections.find((s) => s.id === search.section);
  if (open) {
    return (
      <div key={open.id} className="settings-screen anim-page flex flex-col gap-4">
        <PageHeader title={open.label} />
        {open.panel}
      </div>
    );
  }
  return (
    <>
      <PageHeader title="Settings" />
      <ul className="list-group">
        {sections.map((section) => (
          <li key={section.id}>
            <Link to="/settings" search={{ section: section.id } as never} className="press flex min-h-[72px] items-center gap-4 px-4">
              <Icon name={section.icon} size={24} className="shrink-0 text-ink-2" />
              <span className="min-w-0 flex-1">
                <span className="block text-base">{section.label}</span>
                <span className="block truncate text-sm text-ink-3">{section.note}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

function ActiveStartingPoint() {
  const { code, language } = useActiveLanguage();
  return code ? <StartingPointPanel key={code} lang={code} languageName={language?.name ?? code} /> : null;
}

function ActiveInterests() {
  const { code } = useActiveLanguage();
  return code ? <InterestsPanel key={code} lang={code} /> : null;
}

function GoalsPanel() {
  const { languages, settings } = useActiveLanguage();
  const update = useUpdateSettings();
  const showToast = useUi((s) => s.showToast);
  const [draft, setDraft] = useState<Record<string, number>>({});

  useEffect(() => {
    if (settings) setDraft(settings.goals);
  }, [settings]);

  if (!settings) return <Skeleton className="h-64 rounded-[20px]" />;
  const changed = languages.some((l) => draft[l.code] !== settings.goals[l.code]);
  const valid = Object.values(draft).every((m) => Number.isInteger(m) && m >= 1 && m <= 720);

  return (
    <Panel aria-labelledby="t-goals">
      <PanelTitle id="t-goals">Daily goals</PanelTitle>
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          update.mutate({ goals: draft }, { onSuccess: () => showToast("Daily goals saved") });
        }}
      >
        {languages.map((lang) => (
          <label key={lang.code} className="well flex items-center gap-3 rounded-xl px-3 py-2">
            <span className="flex-1 text-sm">
              <span className="font-semibold">{lang.name}</span> <span className="text-ink-3">{lang.native_name}</span>
            </span>
            <input
              type="number"
              min={1}
              max={720}
              value={draft[lang.code] ?? ""}
              onChange={(e) => setDraft({ ...draft, [lang.code]: Number(e.target.value) })}
              className="min-h-11 w-24 rounded-xl border border-white/14 bg-surface px-3 text-right text-sm"
              aria-label={`${lang.name} daily goal in minutes`}
            />
            <span className="w-8 text-sm text-ink-3">min</span>
          </label>
        ))}
        {update.isError && <p className="text-sm text-red-200">{update.error.message}</p>}
        <div className="flex justify-end">
          <Button variant="primary" type="submit" disabled={!changed || !valid || update.isPending}>
            Save goals
          </Button>
        </div>
      </form>
    </Panel>
  );
}

function TrackerPanel() {
  const { settings } = useActiveLanguage();
  const importer = useImportTracker();
  const flags = useTrackerFlags();
  const countFlag = useCountFlag();
  const [result, setResult] = useState<TrackerImportSummary | null>(null);

  return (
    <Panel aria-labelledby="t-tracker">
      <PanelTitle id="t-tracker">Immersion Tracker</PanelTitle>
      <p className="text-sm leading-relaxed text-ink-2">
        Re-sync whenever your old tracker has new entries. Rows already imported are skipped, so nothing is counted twice.
      </p>
      <p className="well mt-3 truncate rounded-xl px-3 py-2 font-mono text-xs text-ink-2" title={settings?.tracker_path ?? ""}>
        {settings?.tracker_path ?? "No folder configured (set immersion_tracker.path in config/app.local.yaml)"}
      </p>
      <div className="mt-3 flex items-center gap-3">
        <Button
          variant="primary"
          disabled={importer.isPending || !settings?.tracker_path}
          onClick={() => importer.mutate(undefined, { onSuccess: setResult })}
        >
          {importer.isPending ? "Syncing…" : "Sync now"}
        </Button>
        {importer.isError && <span className="text-sm text-red-200">{importer.error.message}</span>}
      </div>

      {result && (
        <table className="mt-4 w-full text-left text-sm">
          <caption className="sr-only">Sync result</caption>
          <thead className="text-xs text-ink-3">
            <tr>
              <th className="py-1 font-medium">Language</th>
              <th className="py-1 font-medium">Status</th>
              <th className="py-1 text-right font-medium">New</th>
              <th className="py-1 text-right font-medium">Already there</th>
            </tr>
          </thead>
          <tbody>
            {result.files.map((file) => (
              <tr key={file.language} className="border-t border-white/8">
                <td className="py-1.5 font-semibold">{file.language.toUpperCase()}</td>
                <td className="py-1.5 text-ink-2">{file.status}</td>
                <td className="py-1.5 text-right">{file.imported}</td>
                <td className="py-1.5 text-right text-ink-2">{file.already_present}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {flags.data && flags.data.length > 0 && (
        <div className="mt-4 flex flex-col gap-2">
          <h3 className="text-sm font-semibold">Not counted: probable double-logs</h3>
          {flags.data.map((flag) => (
            <div key={flag.entry_id} className="well flex flex-wrap items-center gap-3 rounded-xl p-3">
              {/* at least 12rem, so on a phone the button goes below instead of squeezing the text to a sliver */}
              <div className="min-w-[12rem] flex-1 text-sm">
                <div className="truncate font-medium">{flag.title}</div>
                <div className="text-xs text-ink-3">
                  {flag.language.toUpperCase()} · {formatDay(flag.date)}
                  {flag.minutes ? ` · ${formatMinutes(flag.minutes)}` : ""} · {flag.reason}
                </div>
              </div>
              <Button variant="secondary" disabled={countFlag.isPending} onClick={() => countFlag.mutate(flag.entry_id)}>
                It was a rewatch: count it
              </Button>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}

function SystemPanel() {
  const status = useSystemStatus();
  if (status.isError && !status.data) {
    return (
      <Panel>
        <PanelTitle>System</PanelTitle>
        <LoadError what="the computer's checks" error={status.error} onRetry={() => void status.refetch()} />
      </Panel>
    );
  }
  if (!status.data) return <Skeleton className="h-64 rounded-[20px]" />;
  return (
    <Panel aria-labelledby="t-system">
      <PanelTitle id="t-system" aside={<Chip tone={status.data.ok ? "good" : "warn"}>v{status.data.version}</Chip>}>
        System
      </PanelTitle>
      <ul className="flex flex-col gap-1.5">
        {status.data.checks.map((check) => (
          <li key={check.name} className="well flex flex-wrap items-center gap-x-3 gap-y-0.5 rounded-xl px-3 py-2 text-sm">
            <span
              aria-hidden="true"
              className={cx("size-2 shrink-0 rounded-full", check.ok ? "bg-emerald-400" : check.required ? "bg-red-400" : "bg-amber-300")}
            />
            <span className="min-w-0 flex-1 font-medium sm:w-40 sm:flex-none sm:shrink-0">{check.name}</span>
            {/* on a phone the detail gets a line of its own (under the name) instead of a sliver beside it */}
            <span className="w-full min-w-0 truncate pl-5 text-ink-2 sm:w-auto sm:flex-1 sm:pl-0" title={check.detail}>
              {check.ok ? "" : check.required ? "Problem: " : "Later: "}
              {check.detail}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function SourcesSection() {
  const { code, language } = useActiveLanguage();
  return <SourcesPanel lang={code} languageName={language?.name ?? code} />;
}

/** The phone used on its own: the way to pair a computer later (or swap sync files), which is otherwise nowhere. */
function PairLaterPanel() {
  return (
    <Panel aria-labelledby="t-pair-later">
      <PanelTitle id="t-pair-later">Sync with a computer</PanelTitle>
      <p className="text-sm text-ink-2">
        Optional. This phone works on its own; if you also use Lingo OS on a computer, pair them to share your study (both
        keep everything you did), or swap changes through a sync file or a shared folder.
      </p>
      <p className="mt-2 text-xs text-ink-3">
        A paired computer also does what the phone can't yet: AI explanations, the tutor, shadowing and natural voices.
      </p>
      <Link
        to="/connect"
        className="mt-3 inline-flex min-h-11 items-center rounded-xl bg-white/8 px-4 text-sm font-semibold text-ink ring-1 ring-white/14 hover:bg-white/12"
      >
        Pair or sync…
      </Link>
    </Panel>
  );
}

/** On a paired phone: sync with the computer now, with the progress ring (more on the sync screen). */
function PhoneSyncPanel() {
  return (
    <Panel aria-labelledby="t-phone-sync">
      <PanelTitle id="t-phone-sync">Sync with your computer</PanelTitle>
      <PhoneSyncCard compact />
      <p className="mt-3 text-xs text-ink-3">
        <Link to="/connect" className="font-semibold text-accent hover:underline">
          More: sync files, shared folder, saved for offline
        </Link>
      </p>
    </Panel>
  );
}
