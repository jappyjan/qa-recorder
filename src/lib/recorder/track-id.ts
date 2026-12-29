/** Track ids become file names, so only keep characters the storage path regex allows. */
export function safeTrackId(id: string): string {
  const cleaned = id
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 80);
  return cleaned || "track";
}

/** Stable, file-safe id for an audio input device (device ids can be arbitrary strings). */
export function deviceTrackId(deviceId: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < deviceId.length; index++) {
    hash ^= deviceId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `input-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
