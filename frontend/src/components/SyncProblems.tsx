import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { syncApi } from "../api/client";
import { formatDay, localDayOf } from "../lib/format";
import { Button } from "./ui";

/**
 * Changes from another device that this one couldn't merge (docs/SYNC.md, "When a change can't be merged"). Each device
 * shows its own: on the phone its own copy answers. Nothing shows while there are none.
 */
export function SyncProblems() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ["sync-problems"], queryFn: syncApi.problems, refetchInterval: 30_000 });
  const clear = useMutation({
    mutationFn: syncApi.clearProblems,
    onSuccess: (next) => qc.setQueryData(["sync-problems"], next),
  });
  if (!data || data.count === 0) return null;
  const many = data.count === 1 ? "1 change" : `${data.count.toLocaleString()} changes`;
  return (
    <div role="status" className="rounded-xl border border-orange-400/30 bg-orange-400/10 p-3 text-sm text-ink-2">
      <p>
        <span className="font-semibold text-warn">{many} from another device couldn't be merged here</span>
        {data.last_at && ` (latest ${formatDay(localDayOf(data.last_at))})`}. Everything else synced. They stay in the change
        log, so updating the app on every device usually brings them in.
      </p>
      {data.recent.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs font-semibold">What went wrong</summary>
          <ul className="mt-1 flex flex-col gap-1 text-xs text-ink-3">
            {data.recent.map((e) => (
              <li key={`${e.hlc}-${e.at ?? ""}`} className="break-words">
                {e.error}
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="mt-2 flex justify-end">
        <Button variant="ghost" disabled={clear.isPending} onClick={() => clear.mutate()}>
          Clear
        </Button>
      </div>
    </div>
  );
}
