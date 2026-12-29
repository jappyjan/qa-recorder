import { Upload } from "tus-js-client";
import { supabase } from "@/integrations/supabase/client";
import { BUCKET } from "../domain";

/** Uploads a large file in parts and picks up where it left off after a lost connection. */
export async function uploadResumable(
  file: Blob,
  path: string,
  mimeType: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const upload = new Upload(file, {
      endpoint: `${import.meta.env["VITE_SUPABASE_URL"]}/storage/v1/upload/resumable`,
      chunkSize: 6 * 1024 * 1024,
      retryDelays: [0, 2000, 5000, 10_000, 20_000, 30_000],
      uploadDataDuringCreation: true,
      removeFingerprintOnSuccess: true,
      headers: {
        apikey: String(import.meta.env["VITE_SUPABASE_PUBLISHABLE_KEY"]),
        "x-upsert": "true",
      },
      metadata: {
        bucketName: BUCKET,
        objectName: path,
        contentType: mimeType,
        cacheControl: "3600",
      },
      fingerprint: async () => `snag:${path}:${file.size}`,
      // A long upload can outlive one sign-in token, so each request asks for the current one.
      onBeforeRequest: async (request) => {
        const { data } = await supabase.auth.getSession();
        request.setHeader("Authorization", `Bearer ${data.session?.access_token ?? ""}`);
      },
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

  const { data, error } = await supabase.storage.from(BUCKET).info(path);
  if (error) throw error;
  if (data.size !== file.size) throw new Error("The stored recording is incomplete");
}

/** Lists every file in a folder; storage answers with at most `limit` names at a time. */
export async function listFiles(folder: string): Promise<string[]> {
  const names: string[] = [];
  for (;;) {
    const { data, error } = await supabase.storage
      .from(BUCKET)
      .list(folder, { limit: 500, offset: names.length, sortBy: { column: "name", order: "asc" } });
    if (error) throw error;
    if (data.length === 0) return names.map((name) => `${folder}/${name}`);
    names.push(...data.map((file) => file.name));
  }
}

export async function removeFiles(paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 200) {
    const { error } = await supabase.storage.from(BUCKET).remove(paths.slice(i, i + 200));
    if (error) throw error;
  }
}
