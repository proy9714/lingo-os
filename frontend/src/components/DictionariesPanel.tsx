import { useRef, useSyncExternalStore } from "react";

import { useQuery } from "@tanstack/react-query";

import { useActiveLanguage } from "../api/hooks";
import { LANGUAGE_CATALOG } from "../generated/languages";
import { installDictionary, installState, installed, removeDictionary, storeSupported, storeVersion, subscribe } from "../local/langstore";
import { useUi } from "../state/ui";
import { Button, Chip, Panel, PanelTitle, ProgressBar } from "./ui";

/**
 * Settings, on a phone: each language's dictionary kept on this device (docs/PEERS.md, phase A), so words are looked up
 * here, with or without a computer. The same dictionaries the computer downloads; nothing is sent anywhere.
 */
export function DictionariesPanel() {
  const { languages } = useActiveLanguage();
  const version = useSyncExternalStore(subscribe, storeVersion);
  const here = useQuery({ queryKey: ["phone-dictionaries", version], queryFn: installed, enabled: storeSupported() });
  const count = here.data?.length ?? 0;
  return (
    <Panel aria-labelledby="t-dictionaries">
      <PanelTitle id="t-dictionaries" aside={count > 0 ? <Chip>{count} on this phone</Chip> : undefined}>
        Dictionaries on this phone
      </PanelTitle>
      {!storeSupported() ? (
        <p className="text-sm text-ink-2">
          This browser can't keep dictionaries on the device. Words are looked up on your computer while it's in reach, and in the
          items you downloaded.
        </p>
      ) : (
        <>
          <p className="mb-3 text-sm text-ink-2">
            Look words up on this phone, with or without your computer: each language's dictionary, downloaded once. A
            dictionary file you downloaded yourself (a Yomitan zip) works too.
          </p>
          {here.isError && <p role="alert" className="mb-3 text-sm text-red-200">{here.error.message}</p>}
          <ul className="flex flex-col gap-2">
            {languages.map((lang) => (
              <DictionaryRow
                key={lang.code}
                code={lang.code}
                name={lang.name}
                entries={here.data?.filter((d) => d.language === lang.code).reduce((n, d) => n + d.entries, 0) ?? null}
                loading={here.isPending}
              />
            ))}
          </ul>
        </>
      )}
    </Panel>
  );
}

function DictionaryRow({ code, name, entries, loading }: { code: string; name: string; entries: number | null; loading: boolean }) {
  useSyncExternalStore(subscribe, storeVersion);
  const install = installState(code);
  const showToast = useUi((s) => s.showToast);
  const picker = useRef<HTMLInputElement>(null);
  const spec = LANGUAGE_CATALOG.find((s) => s.code === code);
  const has = Boolean(entries);
  const running = install?.status === "running";
  const failed = install?.status === "failed";
  const remove = () =>
    removeDictionary(code).then(
      () => showToast(`${name}'s dictionary removed from this phone.`),
      (error: unknown) => showToast(error instanceof Error ? error.message : "Couldn't remove it."),
    );
  return (
    <li className="well flex flex-col gap-2 rounded-xl px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="min-w-0 grow">
          <span className="block font-semibold">{name}</span>
          <span className="block text-xs text-ink-3">
            {loading
              ? "Checking…"
              : running
                ? install.message
                : has
                  ? `On this phone · ${entries!.toLocaleString("en")} entries`
                  : `Not on this phone yet · ${spec?.dictionary.size_mb ?? "?"} MB download`}
          </span>
        </span>
        {!loading && !running && (
          <span className="flex flex-wrap gap-2">
            {has ? (
              <Button variant="ghost" className="min-h-9 px-3" onClick={remove}>
                Remove
              </Button>
            ) : (
              <Button className="min-h-9 px-3" onClick={() => void installDictionary(code)}>
                {failed ? "Try again" : "Download"}
              </Button>
            )}
            <Button variant="ghost" className="min-h-9 px-3" onClick={() => picker.current?.click()}>
              {has ? "Replace from a file" : "Choose a file"}
            </Button>
            <input
              ref={picker}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              aria-label={`A dictionary file for ${name}`}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void installDictionary(code, file);
              }}
            />
          </span>
        )}
      </div>
      {running && <ProgressBar value={install.progress} label={`${name}'s dictionary`} />}
      {failed && !running && (
        <p role="alert" className="text-xs text-red-200">
          Not added: {install.error}.
        </p>
      )}
    </li>
  );
}
