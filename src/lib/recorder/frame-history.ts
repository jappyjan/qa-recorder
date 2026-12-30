/** An earlier whole-screen frame sent with a check, and how long before the trigger it was taken. */
export interface HistoryFrame {
  full: Blob;
  beforeMs: number;
}

/** Earlier frames attached to one check, oldest first in the request. */
export const HISTORY_FRAMES = 3;

/** Earlier frames only give motion context, so they are smaller than the current screen. */
export const HISTORY_MAX_SIDE = 960;

/** Picks at most `max` snapshots spread across the timeline, oldest first. */
export function pickHistory<T>(items: readonly T[], max = HISTORY_FRAMES): T[] {
  if (max <= 0 || items.length === 0) return [];
  if (items.length <= max) return items.slice();
  if (max === 1) return [items[items.length - 1]!];
  const last = items.length - 1;
  return Array.from({ length: max }, (_, index) => items[Math.round((index * last) / (max - 1))]!);
}
