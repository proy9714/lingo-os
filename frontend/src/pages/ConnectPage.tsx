import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { api } from "../api/client";
import { useActiveLanguage } from "../api/hooks";
import { Pairing } from "../components/Pairing";
import { SyncFilesPanel } from "../components/SyncFilesPanel";
import { SyncProblems } from "../components/SyncProblems";
import { PhoneSyncCard } from "../components/SyncRing";
import { Button, Chip, Panel, PanelTitle } from "../components/ui";
import { downloadItem, refreshDownloads, useDownloads } from "../sync/downloads";
import { flush, pending } from "../sync/outbox";
import { allPacks, deletePack } from "../sync/packs";
import { disconnect, remoteConfig, usedAlone, useSyncState } from "../sync/remote";

/** On the phone: connect to the laptop once, then see sync status and manage what's saved for offline reading. */
export function ConnectPage() {
  const [config, setConfig] = useState(remoteConfig);
  const qc = useQueryClient();
  return config ? (
    // what the computer answered is asked again, now of the phone's own copy
    <Connected onDisconnect={() => (disconnect(), setConfig(null), void qc.invalidateQueries())} />
  ) : (
    <div className="flex flex-col gap-4">
      <Pairing onPaired={() => setConfig(remoteConfig())} />
      {usedAlone() && (
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
          <SyncProblems />
          <SyncFilesPanel phone />
        </div>
      )}
    </div>
  );
}

function Connected({ onDisconnect }: { onDisconnect: () => void }) {
  const config = remoteConfig();
  const { code } = useActiveLanguage();
  const sync = useSyncState();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const packs = useQuery({ queryKey: ["offline-packs"], queryFn: allPacks });
  const shelf = useQuery({
    queryKey: ["content", code, "", "read+manga"],
    queryFn: async () => {
      const read = await api.content(code, "", "read");
      if (code !== "ja") return read;
      // manga volumes too: their page images are saved with them
      const manga = await api.content(code, "", "manga").catch(() => ({ items: [] as typeof read.items }));
      return { ...read, items: [...read.items, ...manga.items] };
    },
  });
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState<number | null>(null);

  useEffect(() => {
    useSyncState.getState().set({ pending: pending().length });
  }, []);

  const syncNow = async () => {
    setMessage(null);
    try {
      const sent = await flush();
      setMessage(
        sent
          ? `Sent ${sent} change${sent === 1 ? "" : "s"}.`
          : "Everything is in sync.",
      );
      void qc.invalidateQueries();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Couldn't reach your Lingo OS.");
    }
  };

  const saveOffline = async (id: number) => {
    const item = shelf.data?.items.find((i) => i.id === id);
    if (!item) return;
    setSaving(id);
    setMessage(null);
    try {
      await downloadItem({ id, type: item.type, title: item.title });
      const failed = useDownloads.getState().jobs[id]?.error;
      if (failed) setMessage(failed);
      void qc.invalidateQueries({ queryKey: ["offline-packs"] });
    } finally {
      setSaving(null);
    }
  };

  const saved = new Set((packs.data ?? []).map((p) => p.item.id));
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <header className="px-1 pt-1">
        <h1 className="text-[28px] font-bold tracking-tight">Phone sync</h1>
        <p className="mt-1.5 text-sm text-ink-2">
          Connected to {config?.hubName ?? "your Lingo OS"}.
        </p>
      </header>
      <Panel>
        <PanelTitle
          aside={
            sync.online === false ? (
              <Chip>computer not in reach</Chip>
            ) : sync.online ? (
              <Chip tone="good">in reach</Chip>
            ) : null
          }
        >
          Status
        </PanelTitle>
        <PhoneSyncCard />
        {sync.pending > 0 && (
          <p className="mt-2 text-sm text-ink-2">
            {`${sync.pending} change${sync.pending === 1 ? "" : "s"} from an older version waiting to be sent.`}
          </p>
        )}
        <div className="mt-3 flex flex-wrap gap-2">
          {sync.pending > 0 && <Button onClick={syncNow}>Send them</Button>}
          <Button
            variant="ghost"
            onClick={() => {
              if (
                window.confirm(
                  "Disconnect from this computer? The phone keeps working on its own with your study, and syncs what changed if you pair again.",
                )
              )
                onDisconnect();
            }}
          >
            Disconnect
          </Button>
        </div>
        {message && <p className="mt-2 text-sm text-ink-2">{message}</p>}
        <div className="mt-3 flex flex-col gap-3">
          <SyncProblems />
          <SyncFilesPanel phone />
        </div>
      </Panel>

      <Panel>
        <PanelTitle>Saved for offline</PanelTitle>
        {!packs.data || packs.data.length === 0 ? (
          <p className="text-sm text-ink-3">
            Nothing yet. Saving is only for when you'll have no internet: articles and videos open without it.
          </p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {packs.data.map((p) => (
              <li
                key={p.item.id}
                className="well flex items-center gap-2 rounded-xl px-3 py-2 text-sm"
              >
                <button
                  type="button"
                  className="min-w-0 flex-1 truncate text-left"
                  onClick={() =>
                    void navigate({
                      // a saved manga volume opens in the manga viewer, a video's transcript in the player
                      to: p.kind === "manga" ? "/manga/$itemId" : p.kind === "media" ? "/watch/$itemId" : "/read/$itemId",
                      params: { itemId: String(p.item.id) },
                    })
                  }
                >
                  {p.item.title}
                </button>
                <span className="text-xs text-ink-3">
                  {p.pages.length} pages
                </span>
                <Button
                  variant="ghost"
                  onClick={async () => {
                    await deletePack(p.item.id);
                    await refreshDownloads();
                    void qc.invalidateQueries({ queryKey: ["offline-packs"] });
                  }}
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        {shelf.data && shelf.data.items.length > 0 && sync.online !== false && (
          <>
            <h3 className="mt-4 mb-2 text-xs font-semibold text-ink-2">
              From your shelf
            </h3>
            <ul className="flex flex-col gap-1.5">
              {shelf.data.items
                .filter((i) => !saved.has(i.id))
                .slice(0, 12)
                .map((i) => (
                  <li key={i.id} className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">{i.title}</span>
                    <Button
                      disabled={saving !== null}
                      onClick={() => saveOffline(i.id)}
                    >
                      {saving === i.id ? "Saving…" : "Save offline"}
                    </Button>
                  </li>
                ))}
            </ul>
          </>
        )}
      </Panel>
    </div>
  );
}
