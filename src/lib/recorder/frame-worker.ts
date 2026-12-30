import { HISTORY_FRAMES, HISTORY_MAX_SIDE, pickHistory, type HistoryFrame } from "./frame-history";
import {
  MIN_CHANGED,
  THUMB_HEIGHT,
  THUMB_WIDTH,
  compareThumbs,
  cropFor,
  shouldCheck,
  type Change,
} from "./frame-rules";

/** Runs outside the page, so watching the picture does not slow down while its tab is hidden. */
export type FrameCommand =
  | { type: "start"; readable: ReadableStream<VideoFrame> }
  | { type: "watch"; on: boolean }
  | { type: "next" }
  | { type: "grab"; id: number };

export type FrameMessage =
  | {
      type: "frame";
      full: Blob;
      crop: Blob | null;
      cropRegion: string | null;
      history: HistoryFrame[];
    }
  | { type: "grabbed"; id: number; full: Blob | null; history: HistoryFrame[] };

interface Snapshot {
  at: number;
  thumb: Uint8Array;
  image: Promise<Blob | null>;
}

let latest: VideoFrame | null = null;
let watching = false;
let busy = false;
let lastSentAt = 0;
let sentThumb: Uint8Array | null = null;
let previousThumb: Uint8Array | null = null;

const snapshots: Snapshot[] = [];
const MAX_SNAPSHOTS = 8;
const SNAPSHOT_INTERVAL_MS = 400;
const SNAPSHOT_CHANGE = 0.002;
let snapshotEncoding = false;

const thumbCanvas = new OffscreenCanvas(THUMB_WIDTH, THUMB_HEIGHT);
const thumbContext = thumbCanvas.getContext("2d", { willReadFrequently: true });

const post = (message: FrameMessage) => self.postMessage(message);

function thumb(frame: VideoFrame): Uint8Array {
  const grey = new Uint8Array(THUMB_WIDTH * THUMB_HEIGHT);
  if (!thumbContext) return grey;
  thumbContext.drawImage(frame, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  const { data } = thumbContext.getImageData(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  for (let i = 0; i < grey.length; i++) {
    grey[i] = ((data[i * 4] ?? 0) * 3 + (data[i * 4 + 1] ?? 0) * 6 + (data[i * 4 + 2] ?? 0)) / 10;
  }
  return grey;
}

async function encode(
  frame: VideoFrame,
  area: { x: number; y: number; w: number; h: number },
  maxSide: number,
): Promise<Blob> {
  const scale = Math.min(1, maxSide / Math.max(area.w, area.h));
  const canvas = new OffscreenCanvas(Math.round(area.w * scale), Math.round(area.h * scale));
  canvas
    .getContext("2d")
    ?.drawImage(frame, area.x, area.y, area.w, area.h, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.82 });
}

const whole = (frame: VideoFrame) => ({
  x: 0,
  y: 0,
  w: frame.displayWidth,
  h: frame.displayHeight,
});

function remember(source: VideoFrame, grey: Uint8Array, at: number) {
  if (snapshotEncoding) return;
  const frame = source.clone();
  snapshotEncoding = true;
  const image = encode(frame, whole(frame), HISTORY_MAX_SIDE)
    .catch((error: unknown) => {
      console.error("Could not read an earlier picture", error);
      return null;
    })
    .finally(() => {
      frame.close();
      snapshotEncoding = false;
    });
  snapshots.push({ at, thumb: grey, image });
  if (snapshots.length > MAX_SNAPSHOTS) snapshots.splice(0, snapshots.length - MAX_SNAPSHOTS);
}

async function earlierFrames(now: number, current: Uint8Array): Promise<HistoryFrame[]> {
  const earlier = snapshots.filter(
    (snapshot) => snapshot.at < now && compareThumbs(snapshot.thumb, current).ratio >= MIN_CHANGED,
  );
  const chosen = pickHistory(earlier, HISTORY_FRAMES);
  const frames = await Promise.all(
    chosen.map(async (snapshot) => {
      const full = await snapshot.image;
      return full ? { full, beforeMs: Math.max(0, Math.round(now - snapshot.at)) } : null;
    }),
  );
  return frames.filter((frame): frame is HistoryFrame => frame !== null);
}

async function send(source: VideoFrame, change: Change, currentThumb: Uint8Array) {
  const frame = source.clone();
  try {
    const triggerAt = performance.now();
    const crop = cropFor(change.box, frame.displayWidth, frame.displayHeight);
    const [history, full, detail] = await Promise.all([
      earlierFrames(triggerAt, currentThumb),
      encode(frame, whole(frame), 1920),
      crop ? encode(frame, crop, 1400) : null,
    ]);
    const share = (value: number, total: number) => (value / total).toFixed(3);
    post({
      type: "frame",
      full,
      crop: detail,
      cropRegion: crop
        ? `[${share(crop.x, frame.displayWidth)}, ${share(crop.y, frame.displayHeight)}, ${share(crop.w, frame.displayWidth)}, ${share(crop.h, frame.displayHeight)}]`
        : null,
      history,
    });
  } finally {
    frame.close();
  }
}

// A faster, lightweight timeline so motion between the one-second checks is not missed.
setInterval(() => {
  if (!latest || !watching) return;
  const current = thumb(latest);
  const last = snapshots[snapshots.length - 1];
  if (last && compareThumbs(last.thumb, current).ratio < SNAPSHOT_CHANGE) return;
  remember(latest, current, performance.now());
}, SNAPSHOT_INTERVAL_MS);

setInterval(() => {
  if (!latest || !watching) return;
  const current = thumb(latest);
  const moving = compareThumbs(previousThumb, current).ratio;
  previousThumb = current;
  if (busy) return;
  const change = compareThumbs(sentThumb, current);
  const now = performance.now();
  if (!shouldCheck(now - lastSentAt, change.ratio, moving)) return;
  busy = true;
  lastSentAt = now;
  sentThumb = current;
  send(latest, change, current).catch((error: unknown) => {
    console.error("Could not read the picture", error);
    busy = false;
  });
}, 1000);

async function read(readable: ReadableStream<VideoFrame>) {
  const reader = readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    latest?.close();
    latest = value;
  }
}

self.onmessage = async (event: MessageEvent<FrameCommand>) => {
  const command = event.data;
  if (command.type === "start") void read(command.readable);
  else if (command.type === "watch") {
    watching = command.on;
    if (!watching) snapshots.length = 0;
  } else if (command.type === "next") busy = false;
  else {
    const frame = latest?.clone() ?? null;
    const triggerAt = performance.now();
    const currentThumb = latest ? thumb(latest) : null;
    try {
      const [full, history] = await Promise.all([
        frame ? encode(frame, whole(frame), 1920) : Promise.resolve(null),
        currentThumb ? earlierFrames(triggerAt, currentThumb) : Promise.resolve([]),
      ]);
      post({ type: "grabbed", id: command.id, full, history });
    } finally {
      frame?.close();
    }
  }
};
