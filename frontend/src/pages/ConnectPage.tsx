import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { api } from "../api/client";
import { useActiveLanguage } from "../api/hooks";
import { Pairing } from "../components/Pairing";
import { SyncFilesPanel } from "../components/SyncFilesPanel";
import { Button, Chip, Panel, PanelTitle } from "../components/ui";
import { downloadItem, refreshDownloads, useDownloads } from "../sync/downloads";
import { flush, pending } from "../sync/outbox";
import { allPacks, deletePack } from "../sync/packs";
import { disconnect, remoteConfig, usedAlone, useSyncState } from "../sync/remote";

/** On the phone: connect to the laptop once, then see sync status and manage what's saved for offline reading. */
export function ConnectPage() {
  const [config, setConfig] = useState(remoteConfig);
  return config ? (
    <Connected onDisconnect={() => (disconnect(), setConfig(null))} />
  ) : (
    <div className="flex flex-col gap-4">
      <Pairing onPaired={() => setConfig(remoteConfig())} />
      {usedAlone() && (
        <div className="mx-auto w-full max-w-2xl">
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
      await import("../local/phone").then((m) => m.syncNow()); // the phone's own copy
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
              <Chip tone="warn">offline</Chip>
            ) : sync.online ? (
              <Chip tone="good">in reach</Chip>
            ) : null
          }
        >
          Status
        </PanelTitle>
        <p className="text-sm text-ink-2">
          {sync.pending
            ? `${sync.pending} change${sync.pending === 1 ? "" : "s"} waiting to sync.`
            : "Nothing waiting to sync."}
          {sync.lastSync &&
            ` Last sync ${new Date(sync.lastSync).toLocaleTimeString()}.`}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button variant="primary" onClick={syncNow}>
            Sync now
          </Button>
          <Button
            variant="ghost"
            onClick={() => {
              if (
                window.confirm(
                  "Disconnect this phone? Unsynced changes stay queued until you connect again.",
                )
              )
                onDisconnect();
            }}
          >
            Disconnect
          </Button>
        </div>
        {message && <p className="mt-2 text-sm text-ink-2">{message}</p>}
        <div className="mt-3">
          <SyncFilesPanel phone />
        </div>
      </Panel>

      <Panel>
        <PanelTitle>Saved for offline</PanelTitle>
        {!packs.data || packs.data.length === 0 ? (
          <p className="text-sm text-ink-3">
            Nothing yet. Save texts below while you're on the home Wi-Fi.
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
                      to: "/read/$itemId",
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
