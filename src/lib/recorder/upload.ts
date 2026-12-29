import { Upload } from "tus-js-client";
import { listRecordingFiles, removeRecordingFiles } from "../session.functions";
import type { Folder } from "../storage-types";

/** Size of an already finished file, or null when the target does not exist yet. */
async function storedSize(path: string): Promise<number | null> {
  const head = await fetch(`/api/files/${path}`, {
    method: "HEAD",
    credentials: "same-origin",
  });
  if (!head.ok) return null;
  const raw = head.headers.get("content-length");
  const size = Number(raw);
  return raw !== null && Number.isFinite(size) ? size : null;
}

/** Uploads a large file in parts and picks up where it left off after a lost connection. */
export async function uploadResumable(
  file: Blob,
  path: string,
  mimeType: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  // A retry after a lost final response finds the finished file already in place.
  if ((await storedSize(path)) === file.size) {
    onProgress(1);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const upload = new Upload(file, {
      endpoint: `${window.location.origin}/files`,
      chunkSize: 6 * 1024 * 1024,
      retryDelays: [0, 2000, 5000, 10_000, 20_000, 30_000],
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      metadata: {
        objectName: path,
        contentType: mimeType,
      },
      fingerprint: async () => `snag:${path}:${file.size}`,
      onProgress: (sent, total) => onProgress(total > 0 ? sent / total : 0),
      onSuccess: () => resolve(),
      onError: reject,
    });
    upload
      .findPreviousUploads()
      .then((previous) => {
        if (previous[0]) upload.resumeFromPreviousUpload(previous[0]);
        upload.start();
      })
      .catch(reject);
  });

  const size = await storedSize(path);
  if (size === null) throw new Error("The stored recording is missing");
  if (size !== file.size) throw new Error("The stored recording is incomplete");
}

/** Lists every file in a session folder. */
export async function listFiles(sessionId: string, folder: Folder): Promise<string[]> {
  return listRecordingFiles({ data: { sessionId, folder } });
}

export async function removeFiles(sessionId: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await removeRecordingFiles({ data: { sessionId, paths } });
}
