import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  Input,
  Output,
  StreamTarget,
  WebMOutputFormat,
} from "mediabunny";
import type { SessionClockData } from "../log-clock";
import { saveSessionClock } from "../log.functions";
import { getSessionMedia, markSessionReady, upsertMediaFile } from "../session.functions";
import { isUnauthorizedError, notifyAuthExpired } from "../auth-errors";
import {
  clearRecording,
  getRecording,
  readPieces,
  updateRecording,
  type TrackInfo,
} from "./local-store";
import { safeTrackId } from "./track-id";
import { listFiles, removeFiles, uploadResumable } from "./upload";

export interface FinaliseProgress {
  label: string;
  fraction: number;
}

/** Rewrites a live recording with a duration and an index, so the player can jump anywhere. */
export async function makeSeekable(
  source: Blob,
  name: string,
): Promise<{ file: File; durationMs: number; discard: () => Promise<void> }> {
  const folder = await navigator.storage.getDirectory();
  const discard = () => folder.removeEntry(name).catch(() => undefined);
  try {
    const handle = await folder.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    const input = new Input({ source: new BlobSource(source), formats: ALL_FORMATS });
    const output = new Output({
      format: new WebMOutputFormat(),
      target: new StreamTarget(writable, { chunked: true }),
    });
    const conversion = await Conversion.init({ input, output, showWarnings: false });
    if (!conversion.isValid) throw new Error("The recording could not be read");
    await conversion.execute();
    return {
      file: await handle.getFile(),
      durationMs: Math.round((await input.computeDuration()) * 1000),
      discard,
    };
  } catch (error) {
    // Do not leave a half-written temporary file in browser storage.
    await discard();
    throw error;
  }
}

async function backupPieces(sessionId: string): Promise<Blob[]> {
  const pieces: Blob[] = [];
  for (const path of await listFiles(sessionId, "parts")) {
    const response = await fetch(`/api/files/${path}`, { credentials: "same-origin" });
    if (!response.ok) {
      throw Object.assign(new Error("A saved piece of the recording is missing"), {
        status: response.status,
      });
    }
    pieces.push(await response.blob());
  }
  return pieces;
}

const VIDEO_TRACK: TrackInfo = { id: "video", kind: "video", label: "Screen recording" };

/** Persists the recording clock from this browser (used on stop and crash recovery). */
async function persistLocalClock(
  sessionId: string,
  local: Awaited<ReturnType<typeof getRecording>>,
): Promise<void> {
  let clock: SessionClockData | null = local?.clock ?? null;
  if (!clock && local && Number.isFinite(local.startedAt)) {
    clock = { startedAt: new Date(local.startedAt).toISOString(), stoppedAt: null, pauses: [] };
  }
  if (!clock) return;
  try {
    await saveSessionClock({
      data: {
        sessionId,
        clock,
        ...(typeof local?.clockRevision === "number" ? { revision: local.clockRevision } : {}),
      },
    });
  } catch (error) {
    console.error("Could not save the recording clock", error);
  }
}

/** Turns the saved pieces into finished files. Safe to run again after it was interrupted. */
export async function finaliseRecording(
  sessionId: string,
  onProgress: (progress: FinaliseProgress) => void,
): Promise<void> {
  const local = await getRecording(sessionId);
  await persistLocalClock(sessionId, local);
  const stored = await getSessionMedia({ data: { sessionId } });
  const finished = new Set(stored.map((file) => file.track));
  let duration = Math.max(0, ...stored.map((file) => file.duration_ms));

  const tracks = local?.tracks ?? [VIDEO_TRACK];
  for (const track of tracks) {
    const trackId = safeTrackId(track.id);
    if (finished.has(trackId)) continue;
    const label = track.kind === "video" ? "Saving the recording" : `Saving ${track.label}`;
    onProgress({ label, fraction: 0 });
    let pieces = local ? await readPieces(sessionId, track.id) : [];
    if (pieces.length === 0 && track.kind === "video") pieces = await backupPieces(sessionId);
    if (pieces.length === 0) {
      if (track.kind === "video") throw new Error("No recording was found for this session");
      continue;
    }
    const mimeType = track.kind === "video" ? "video/webm" : "audio/webm";
    const result = await makeSeekable(
      new Blob(pieces, { type: mimeType }),
      `${sessionId}-${trackId}.webm`,
    );
    try {
      const path = `${sessionId}/media/${trackId}.webm`;
      await uploadResumable(result.file, path, mimeType, (fraction) =>
        onProgress({ label, fraction }),
      );
      await upsertMediaFile({
        data: {
          sessionId,
          track: trackId,
          kind: track.kind,
          label: track.label,
          path,
          mimeType,
          sizeBytes: result.file.size,
          durationMs: result.durationMs,
        },
      });
      if (track.kind === "video") duration = result.durationMs;
    } finally {
      await result.discard();
    }
  }

  await markSessionReady({ data: { sessionId, durationMs: duration } });
  // Remember that the server already has the finished recording so lingering local
  // data waiting for cleanup does not block the pending AI checks.
  try {
    await updateRecording(sessionId, (current) => ({ ...current, serverReady: true }));
  } catch (error) {
    console.error("Could not record that the recording is ready on the server", error);
  }
  // Cleanup is retried by recovery if it fails: a lingering local record is
  // finalised again (finding every track done) and cleaned up then.
  await cleanupAfterReady(sessionId);
}

async function cleanupAfterReady(sessionId: string): Promise<void> {
  // Clean up server parts before dropping the local record: if the server cleanup
  // fails due to a network/auth error, the lingering local record retries it.
  let serverCleaned = true;
  try {
    await removeFiles(sessionId, await listFiles(sessionId, "parts"));
  } catch (error) {
    serverCleaned = false;
    if (isUnauthorizedError(error)) notifyAuthExpired();
    console.error("The backup pieces could not be cleaned up after saving", error);
  }
  if (!serverCleaned) return;
  try {
    await clearRecording(sessionId);
  } catch (error) {
    console.error("The local copy could not be cleaned up after saving", error);
  }
}
