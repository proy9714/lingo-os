// Work this phone asks a computer to do (a transcript, the text in manga pages), how it stands, and a book or volume
// that's on another device (docs/PEERS.md). Asking works with no connection: it goes with the next sync.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";

import { api } from "../api/client";
import type { Ability, WorkRequest } from "../local/work-requests";
import { usePhoneLayout } from "../lib/layout";
import { useTransfers } from "../local/transfers";
import { formatBytes } from "../sync/downloads";
import { onPhone, remoteConfig, usedAlone, useSyncState } from "../sync/remote";
import { RowBody } from "./RowList";
import { Button, Chip, LoadError, Panel, PanelTitle, ProgressBar } from "./ui";

type What = "transcribe" | "manga-ocr";
const WORDS: Record<What, { ask: string; name: string; tool: string; working: string }> = {
  transcribe: { ask: "Ask your computer for a transcript", name: "Transcript", tool: "make transcripts", working: "is listening and writing it down" },
  "manga-ocr": { ask: "Ask your computer to read the pages", name: "Text in the pages", tool: "read manga pages", working: "is reading the pages" },
};
const words = (what: string) => WORDS[what as What] ?? WORDS.transcribe;

const useRequests = (itemId?: number) =>
  useQuery({
    queryKey: ["work-requests", itemId ?? null],
    queryFn: () => api.workRequests(itemId),
    refetchInterval: (q) => (q.state.data?.requests.some((r) => r.status === "waiting" || r.status === "working") ? 15_000 : false),
  });

/** Take it to the computer now, if it's in reach; else it goes with the next sync. */
const deliver = async () => {
  if (remoteConfig() && useSyncState.getState().online) await import("../local/phone").then((m) => m.syncNow());
};

/** Whether anything can come of it: said before you ask, and while it waits. */
function Needs({ what, ability }: { what: string; ability?: Ability }) {
  if (usedAlone()) {
    return (
      <p className="text-xs text-ink-3">
        This needs a computer with Lingo OS that can {words(what).tool}. None is paired with this phone:{" "}
        <Link to="/settings" hash="sync" className="font-semibold text-accent hover:underline">pair one in Settings</Link>. You can ask now; it waits until then.
      </p>
    );
  }
  if (!ability?.computers) return <p className="text-xs text-ink-3">Your computer does this once it has the latest Lingo OS and the two have synced.</p>;
  if (!ability.ready && ability.why) return <p className="text-xs text-ink-3">{ability.why}</p>;
  return null;
}

function Actions({ request }: { request: WorkRequest }) {
  const qc = useQueryClient();
  const again = () => void qc.invalidateQueries({ queryKey: ["work-requests"] });
  const act = useMutation({
    mutationFn: async (action: "cancel" | "retry") => {
      const result = await api.workRequestAction(request.id, action);
      void deliver().catch(() => undefined).finally(again);
      return result;
    },
    onSettled: again,
  });
  const open = request.status === "waiting" || request.status === "working";
  const check = useMutation({ mutationFn: deliver, onSettled: again });
  return (
    <div className="flex flex-wrap items-center gap-2">
      {(request.status === "failed" || request.status === "cancelled") && (
        <Button disabled={act.isPending} onClick={() => act.mutate("retry")}>Ask again</Button>
      )}
      {(open || request.status === "done") && onPhone() && !usedAlone() && (
        <Button disabled={check.isPending} onClick={() => check.mutate()}>{check.isPending ? "Checking…" : "Check now"}</Button>
      )}
      {open && <Button variant="ghost" disabled={act.isPending} onClick={() => act.mutate("cancel")}>Cancel</Button>}
      {(act.isError || check.isError) && <p role="alert" className="w-full text-xs text-red-200">{(act.error ?? check.error)?.message}</p>}
    </div>
  );
}

function Standing({ request }: { request: WorkRequest }) {
  const computer = request.device ?? "Your computer";
  if (request.status === "working") return <p>{computer} {words(request.what).working}. It arrives with a later sync.</p>;
  if (request.status === "done") return <p>{computer} is done. It's fetched at the next sync over Wi-Fi.</p>;
  if (request.status === "failed") return <p>It didn't work: {request.note ?? "no reason was given."}</p>;
  if (request.status === "cancelled") return <p>Cancelled.</p>;
  return <p>{request.note ?? "Asked. Your computer takes it at the next sync."}</p>;
}

/** On an item that lacks its text: ask a computer for it, and see how that goes. */
export function AskComputer({ itemId, what }: { itemId: number; what: What }) {
  const qc = useQueryClient();
  const found = useRequests(itemId);
  const again = () => void qc.invalidateQueries({ queryKey: ["work-requests"] });
  const ask = useMutation({
    mutationFn: async () => {
      const made = await api.askForWork(itemId, what);
      void deliver().catch(() => undefined).finally(again); // out of reach: it goes with the next sync
      return made;
    },
    onSettled: again,
  });
  if (found.isError) return <LoadError what="your requests" error={found.error} onRetry={() => void found.refetch()} />;
  if (!found.data) return null;
  const request = found.data.requests.find((r) => r.what === what);
  const ability = found.data.abilities[what];
  return (
    <div className="flex w-full flex-col items-start gap-2 text-sm text-ink-2">
      {request ? (
        <>
          <Standing request={request} />
          <Actions request={request} />
        </>
      ) : (
        <Button disabled={ask.isPending} onClick={() => ask.mutate()}>{ask.isPending ? "Asking…" : words(what).ask}</Button>
      )}
      {(!request || (request.status === "waiting" && !request.note)) && <Needs what={what} ability={ability} />}
      {ask.isError && <p role="alert" className="text-xs text-red-200">{ask.error.message}</p>}
    </div>
  );
}

/** A book or volume whose file is on another device: how large it is, and keeping it on this phone too. */
export function FileFromComputer({ itemId }: { itemId: number }) {
  const qc = useQueryClient();
  const phone = onPhone();
  const state = useQuery({ queryKey: ["item-file", itemId], queryFn: () => api.itemFile(itemId), enabled: phone });
  const transfer = useTransfers().get(itemId);
  const online = useSyncState((s) => s.online);
  const again = () => void qc.invalidateQueries({ queryKey: ["item-file", itemId] });
  const keep = useMutation({
    mutationFn: async (wanted: boolean) => {
      await api.keepItemFile(itemId, wanted);
      again();
      if (wanted && online) {
        const problems = await import("../local/phone").then((m) => m.transferFiles());
        if (problems.length) throw new Error(problems[0]);
      }
    },
    onSettled: () => void qc.invalidateQueries(),
  });
  const data = state.data;
  if (!phone || !data || data.here || !data.file) return null;
  const done = transfer?.done ?? data.received / data.file.bytes;
  return (
    <div className="glass flex flex-col gap-3 rounded-2xl px-4 py-3 text-sm text-ink-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="min-w-0 flex-1">
          {data.keep
            ? transfer
              ? `Bringing it to this phone: ${Math.round(done * 100)}% of ${formatBytes(data.file.bytes)}.`
              : online
                ? "It comes to this phone at the next sync."
                : "It comes to this phone when your computer is in reach."
            : `This is on your computer (${formatBytes(data.file.bytes)}). Keep it on this phone to read it anywhere.`}
        </span>
        <Button disabled={keep.isPending && !data.keep} variant={data.keep ? "ghost" : "secondary"} onClick={() => keep.mutate(!data.keep)}>
          {data.keep ? "Cancel" : "Keep on this phone"}
        </Button>
      </div>
      {data.keep && done > 0 && <ProgressBar value={done} label="Bringing the file to this phone" />}
      {(data.error ?? keep.error?.message) && <p role="alert" className="text-xs text-red-200">{data.error ?? keep.error?.message}</p>}
    </div>
  );
}

const TONE = { waiting: "neutral", working: "accent", done: "good", failed: "warn", cancelled: "neutral" } as const;
const LABEL = { waiting: "waiting", working: "being done", done: "done", failed: "failed", cancelled: "cancelled" } as const;

const openRequest = (request: WorkRequest) => ({
  to: request.what === "manga-ocr" ? ("/manga/$itemId" as const) : ("/watch/$itemId" as const), params: { itemId: String(request.item_id) },
});

/** Every request, from any of your devices. Nothing at all while there are none. `inside`: part of another panel. */
export function RequestsPanel({ inside = false }: { inside?: boolean }) {
  const found = useRequests();
  const list = found.data?.requests.slice(0, 30) ?? [];
  const phone = usePhoneLayout();
  if (!list.length) return null;
  if (phone && !inside) {
    return (
      <section aria-labelledby="t-requests">
        <h2 id="t-requests" className="px-4 pb-2 text-sm font-medium text-accent">Asked of your computer</h2>
        <ul className="list-group">
          {list.map((request, n) => (
            <li key={request.id}>
              <Link {...openRequest(request)} className="press flex min-h-[72px] items-center gap-4 px-4">
                <RowBody
                  icon={request.what === "manga-ocr" ? "manga" : "words"} label={<span className="block truncate">{request.title}</span>}
                  note={words(request.what).name} index={n} aside={<Chip tone={TONE[request.status]}>{LABEL[request.status]}</Chip>}
                />
              </Link>
              {request.status !== "done" && (
                <div className="flex flex-col gap-2 px-4 pb-3 text-sm text-ink-2">
                  {request.note && <p>{request.note}</p>}
                  <Actions request={request} />
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>
    );
  }
  const all = (
    <>
      <PanelTitle id="t-requests">Asked of your computer</PanelTitle>
      <ul className="flex flex-col divide-y divide-white/8">
        {list.map((request) => (
          <li key={request.id} className="flex flex-col gap-2 py-3 text-sm text-ink-2">
            <div className="flex items-center justify-between gap-3">
              <Link
                {...openRequest(request)}
                className="flex min-h-12 min-w-0 flex-1 flex-col justify-center hover:text-accent"
              >
                <span className="truncate font-semibold text-ink">{request.title}</span>
                <span className="text-xs">{words(request.what).name}</span>
              </Link>
              <Chip tone={TONE[request.status]}>{LABEL[request.status]}</Chip>
            </div>
            {request.note && <p className="text-xs">{request.note}</p>}
            {request.status !== "done" && <Actions request={request} />}
          </li>
        ))}
      </ul>
    </>
  );
  return inside ? <section aria-labelledby="t-requests" className="pt-2">{all}</section> : <Panel aria-labelledby="t-requests">{all}</Panel>;
}
