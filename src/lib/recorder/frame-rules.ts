import type { Region } from "../domain";

export const THUMB_WIDTH = 96;
export const THUMB_HEIGHT = 54;
const PIXEL_THRESHOLD = 16;
export const MIN_CHANGED = 0.0015;
const CHECK_INTERVAL_MS = 4000;
const RESTLESS_INTERVAL_MS = 8000;

export interface Change {
  ratio: number;
  box: Region | null;
}

/** Which part of the picture differs between two small greyscale copies. */
export function compareThumbs(before: Uint8Array | null, after: Uint8Array): Change {
  if (!before) return { ratio: 1, box: { x: 0, y: 0, w: 1, h: 1 } };
  let count = 0;
  let left = THUMB_WIDTH;
  let top = THUMB_HEIGHT;
  let right = -1;
  let bottom = -1;
  for (let i = 0; i < after.length; i++) {
    if (Math.abs((after[i] ?? 0) - (before[i] ?? 0)) < PIXEL_THRESHOLD) continue;
    count++;
    const x = i % THUMB_WIDTH;
    const y = Math.floor(i / THUMB_WIDTH);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (count === 0) return { ratio: 0, box: null };
  return {
    ratio: count / after.length,
    box: {
      x: left / THUMB_WIDTH,
      y: top / THUMB_HEIGHT,
      w: (right - left + 1) / THUMB_WIDTH,
      h: (bottom - top + 1) / THUMB_HEIGHT,
    },
  };
}

/** Checks a changed picture once it has settled; a picture that never settles is checked less often. */
export function shouldCheck(msSinceLast: number, changed: number, moving: number): boolean {
  if (changed < MIN_CHANGED || msSinceLast < CHECK_INTERVAL_MS) return false;
  return moving < 0.02 || msSinceLast >= RESTLESS_INTERVAL_MS;
}

/** Cut-out in source pixels around a change, or null when the whole picture is already sharp enough. */
export function cropFor(
  box: Region | null,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } | null {
  const sharpPixels = 1300 * 1300;
  if (!box || width * height <= sharpPixels * 1.15 || box.w * box.h > 0.6) return null;
  const w = Math.min(width, Math.max(640, Math.round(box.w * width * 1.3)));
  const h = Math.min(height, Math.max(480, Math.round(box.h * height * 1.3)));
  const x = Math.round((box.x + box.w / 2) * width - w / 2);
  const y = Math.round((box.y + box.h / 2) * height - h / 2);
  return {
    x: Math.max(0, Math.min(width - w, x)),
    y: Math.max(0, Math.min(height - h, y)),
    w,
    h,
  };
}
