import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  Input,
  Output,
  StreamTarget,
  WebMOutputFormat,
} from "mediabunny";
import { supabase } from "@/integrations/supabase/client";
import { BUCKET } from "../domain";
import { clearRecording, getRecording, readPieces, type TrackInfo } from "./local-store";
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
    discard: () => folder.removeEntry(name).catch(() => undefined),
  };
}

async function backupPieces(sessionId: string): Promise<Blob[]> {
  const pieces: Blob[] = [];
  for (const path of await listFiles(`${sessionId}/parts`)) {
    const { data, error } = await supabase.storage.from(BUCKET).download(path);
    if (error) throw error;
    pieces.push(data);
  }
  return pieces;
}

const VIDEO_TRACK: TrackInfo = { id: "video", kind: "video", label: "Screen recording" };

/** Turns the saved pieces into finished files. Safe to run again after it was interrupted. */
export async function finaliseRecording(
  sessionId: string,
  onProgress: (progress: FinaliseProgress) => void,
): Promise<void> {
  const local = await getRecording(sessionId);
  const { data: stored, error: storedError } = await supabase
    .from("media_files")
    .select("track, duration_ms")
    .eq("session_id", sessionId);
  if (storedError) throw storedError;
  const finished = new Set(stored.map((file) => file.track));
  let duration = Math.max(0, ...stored.map((file) => file.duration_ms));

  const tracks = local?.tracks ?? [VIDEO_TRACK];
  for (const track of tracks) {
    if (finished.has(track.id)) continue;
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
      `${sessionId}-${track.id}.webm`,
    );
    const path = `${sessionId}/media/${track.id}.webm`;
    await uploadResumable(result.file, path, mimeType, (fraction) =>
      onProgress({ label, fraction }),
    );
    const { error } = await supabase.from("media_files").upsert(
      {
        session_id: sessionId,
        track: track.id,
        kind: track.kind,
        label: track.label,
        path,
        mime_type: mimeType,
        size_bytes: result.file.size,
        duration_ms: result.durationMs,
      },
      { onConflict: "session_id,track" },
    );
    if (error) throw error;
    if (track.kind === "video") duration = result.durationMs;
    await result.discard();
  }

  const { error } = await supabase
    .from("sessions")
    .update({ status: "ready", duration_ms: duration })
    .eq("id", sessionId);
  if (error) throw error;
  await clearRecording(sessionId);
  await removeFiles(await listFiles(`${sessionId}/parts`));
}
