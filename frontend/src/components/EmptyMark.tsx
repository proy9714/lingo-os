import { Icon, type IconName } from "./Icon";

/** The sign above "nothing here yet" on a phone, so an empty screen looks meant and not broken. */
export function EmptyMark({ icon }: { icon: IconName }) {
  return (
    <span aria-hidden="true" className="tonal mx-auto mb-5 hidden size-20 place-items-center rounded-[28px] text-accent phone:grid">
      <Icon name={icon} size={36} />
    </span>
  );
}
