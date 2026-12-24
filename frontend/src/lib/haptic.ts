/** A light tick under the finger, for something that was saved or picked up. Nothing where there's no touch screen. */
export function tick(ms = 12): void {
  if (typeof window === "undefined" || !window.matchMedia?.("(pointer: coarse)").matches) return;
  try {
    navigator.vibrate?.(ms);
  } catch {
    // no vibration here
  }
}
