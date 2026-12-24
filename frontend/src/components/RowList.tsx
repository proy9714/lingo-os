import type { ReactNode } from "react";

import { Icon, type IconName } from "./Icon";

/** A soft colour for a row's icon, so a long list has landmarks (each one readable on the dark tile behind it). */
const TINTS = ["#8ab4f8", "#f6b26b", "#81c995", "#d7aefb", "#f28b82", "#78d9ec", "#fdd663", "#ff8bcb"];

/** The inside of a phone list's row: an icon on a coloured tile, a label and a line about it. */
export function RowBody({ icon, label, note, index, aside }: { icon: IconName; label: ReactNode; note?: ReactNode; index: number; aside?: ReactNode }) {
  return (
    <>
      <span className="row-tile" style={{ "--tile": TINTS[index % TINTS.length] } as React.CSSProperties}>
        <Icon name={icon} size={22} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-base font-medium">{label}</span>
        {note && <span className="block truncate text-sm text-ink-3">{note}</span>}
      </span>
      {aside}
    </>
  );
}
