import { api } from "../api/client";
import { forget } from "./stableOrder";

/** Keep how far you've read. Past the first pages it's no longer new to you: off every list of suggestions. */
export function saveProgress(id: number, page: number, total: number) {
  if (page / Math.max(1, total) >= 0.05) forget(id);
  return api.readProgress(id, page, total);
}
