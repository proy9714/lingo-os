/** Whether a key press belongs to something else than the page: a field, a list to choose from, or a shortcut (Alt+← is Back). */
export function keyIsTaken(event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "target">): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return true;
  const target = event.target as HTMLElement | null;
  return Boolean(target && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable));
}
