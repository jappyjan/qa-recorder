import { Upload, type PreviousUpload } from "tus-js-client";
import { listRecordingFiles, removeRecordingFiles } from "../session.functions";
import type { Folder } from "../storage-types";

/** Size of an already finished file, or null when the target does not exist yet. */
async function storedSize(path: string): Promise<number | null> {
  const head = await fetch(`/api/files/${path}`, {
    method: "HEAD",
    credentials: "same-origin",
  });
  if (head.status === 401 || head.status === 403) {
    throw Object.assign(new Error("Sign in again to sync."), { status: head.status });
  }
  if (!head.ok) return null;
  const raw = head.headers.get("content-length");
  const size = Number(raw);
  return raw !== null && Number.isFinite(size) ? size : null;
}

function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const response = (error as { originalResponse?: { getStatus?: () => number } | null })
    .originalResponse;
  const status = response?.getStatus?.();
  return typeof status === "number" ? status : null;
}

/** A TUS upload URL that the server no longer knows (expired after 24 h or deleted). */
export function isExpiredUploadError(error: unknown): boolean {
  const status = statusOf(error);
  if (status === 404 || status === 410) return true;
  const message = error instanceof Error ? error.message : "";
  return /\b(404|410)\b/.test(message) || /upload.*(not found|expired|unknown)/i.test(message);
}

const fingerprintFor = (path: string, file: Blob) => `snag:${path}:${file.size}`;

function clearStoredUploads(fingerprint: string, previous?: PreviousUpload | null): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (previous?.urlStorageKey) localStorage.removeItem(previous.urlStorageKey);
    const prefix = `tus::${fingerprint}::`;
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // A browser without usable local storage simply cannot resume earlier uploads.
  }
}

async function startUpload(
  file: Blob,
  path: string,
  mimeType: string,
  onProgress: (fraction: number) => void,
  resume: boolean,
  state: { previous: PreviousUpload | null },
): Promise<void> {
  const fingerprint = fingerprintFor(path, file);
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
      fingerprint: async () => fingerprint,
      onProgress: (sent, total) => onProgress(total > 0 ? sent / total : 0),
      onSuccess: () => resolve(),
      onError: reject,
    });
    let started = false;
    const start = () => {
      if (started) return;
      started = true;
      upload.start();
    };
    if (!resume) {
      start();
      return;
    }
    upload
      .findPreviousUploads()
      .then((previous) => {
        const found = previous[0] ?? null;
        state.previous = found;
        if (found?.uploadUrl) {
          upload.resumeFromPreviousUpload(found);
          start();
          return;
        }
        if (found) clearStoredUploads(fingerprint, found);
        start();
      })
      .catch(reject);
  });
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
  const fingerprint = fingerprintFor(path, file);
  const state: { previous: PreviousUpload | null } = { previous: null };
  try {
    await startUpload(file, path, mimeType, onProgress, true, state);
  } catch (error) {
    if (!isExpiredUploadError(error)) throw error;
    // The stored upload expired or vanished; forget it and start one fresh upload.
    clearStoredUploads(fingerprint, state.previous);
    state.previous = null;
    onProgress(0);
    await startUpload(file, path, mimeType, onProgress, false, state);
  }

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
