import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

export function recordingsDir(): string {
  return (process.env["RECORDINGS_DIR"]?.trim() || "./data/recordings").replace(/\/+$/, "");
}

export const FOLDERS = ["parts", "media", "shots"] as const;
export type Folder = (typeof FOLDERS)[number];

export interface ParsedPath {
  sessionId: string;
  folder: Folder;
  name: string;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `<sessionId>/(parts|media|shots)/<name>` with no traversal or hidden files. */
export function parseRecordingPath(path: string): ParsedPath | null {
  const parts = path.split("/");
  if (parts.length !== 3) return null;
  const [sessionId, folder, name] = parts;
  if (!sessionId || !folder || !name) return null;
  if (!SESSION_ID.test(sessionId)) return null;
  if (!(FOLDERS as readonly string[]).includes(folder)) return null;
  if (!NAME.test(name) || name === "." || name === "..") return null;
  return { sessionId, folder: folder as Folder, name };
}

export function isSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

/** Absolute path under RECORDINGS_DIR, refusing anything that could escape it. */
export function resolveRecordingPath(path: string): { file: string; parsed: ParsedPath } | null {
  const parsed = parseRecordingPath(path);
  if (!parsed) return null;
  const root = resolve(recordingsDir());
  const file = resolve(root, parsed.sessionId, parsed.folder, parsed.name);
  if (!file.startsWith(`${root}${sep}`)) return null;
  return { file, parsed };
}

/**
 * Rejects any existing symlink in the path below RECORDINGS_DIR (session, folder or file).
 * Missing trailing components are fine: they are created by the caller.
 */
export async function ensureNoSymlink(file: string): Promise<void> {
  const root = resolve(recordingsDir());
  if (!file.startsWith(`${root}${sep}`)) throw new Error("Path outside the recordings directory");
  let current = root;
  for (const part of file.slice(root.length + 1).split(sep)) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error("Symbolic links are not allowed in the recordings directory");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

export async function writeRecordingFile(
  path: string,
  data: Uint8Array | string | Blob,
): Promise<void> {
  const target = resolveRecordingPath(path);
  if (!target) throw new Error("Invalid recording path");
  await ensureNoSymlink(target.file);
  await mkdir(dirname(target.file), { recursive: true });
  await ensureNoSymlink(target.file);
  const temp = `${target.file}.${crypto.randomUUID()}.tmp`;
  const bytes =
    data instanceof Blob
      ? new Uint8Array(await data.arrayBuffer())
      : typeof data === "string"
        ? new TextEncoder().encode(data)
        : data;
  await writeFile(temp, bytes, { flag: "wx" });
  await rename(temp, target.file);
}

const MAX_FILE_BYTES = 256 * 1024 * 1024;

/** Streams a request body to a recording file; rejects oversized bodies. */
export async function receiveRecordingFile(path: string, body: ReadableStream<Uint8Array> | null) {
  const target = resolveRecordingPath(path);
  if (!target) throw Object.assign(new Error("Invalid path"), { status: 400 });
  if (!body) throw Object.assign(new Error("Missing body"), { status: 400 });
  let temp = "";
  let bytes = 0;
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MAX_FILE_BYTES) {
        controller.error(Object.assign(new Error("File too large"), { status: 413 }));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  try {
    await ensureNoSymlink(target.file);
    await mkdir(dirname(target.file), { recursive: true });
    await ensureNoSymlink(target.file);
    temp = `${target.file}.${crypto.randomUUID()}.tmp`;
    await pipeline(
      Readable.fromWeb(body.pipeThrough(counter) as unknown as NodeReadableStream),
      createWriteStream(temp, { flags: "wx" }),
    );
    await rename(temp, target.file);
  } catch (error) {
    if (temp) await unlink(temp).catch(() => undefined);
    const status = (error as { status?: number }).status;
    if (status) throw error;
    if (error instanceof Error && error.message.startsWith("Symbolic links")) {
      throw Object.assign(error, { status: 403 });
    }
    throw error;
  }
  return bytes;
}

export async function statRecordingFile(path: string): Promise<number | null> {
  const target = resolveRecordingPath(path);
  if (!target) return null;
  try {
    await ensureNoSymlink(target.file);
    const info = await lstat(target.file);
    return info.isFile() ? info.size : null;
  } catch {
    return null;
  }
}

export async function listRecordingFolder(sessionId: string, folder: Folder): Promise<string[]> {
  if (!SESSION_ID.test(sessionId)) return [];
  const dir = resolve(recordingsDir(), sessionId, folder);
  try {
    await ensureNoSymlink(join(dir, "probe"));
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && NAME.test(entry.name))
      .map((entry) => `${sessionId}/${folder}/${entry.name}`)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function removeRecordingFile(path: string): Promise<void> {
  const target = resolveRecordingPath(path);
  if (!target) throw new Error("Invalid recording path");
  await ensureNoSymlink(target.file);
  await unlink(target.file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

export async function removeSessionDirectory(sessionId: string): Promise<void> {
  if (!SESSION_ID.test(sessionId)) throw new Error("Invalid session id");
  const dir = resolve(recordingsDir(), sessionId);
  await ensureNoSymlink(join(dir, "probe"));
  await rm(dir, { recursive: true, force: true });
}

export function contentTypeFor(name: string): string {
  switch (extname(name).toLowerCase()) {
    case ".webm":
      return "video/webm";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".wav":
      return "audio/wav";
    case ".mp4":
      return "video/mp4";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}

function contentDisposition(filename: string): string {
  const safe = filename.replace(/[^\w.\- ]+/g, "_").slice(0, 160) || "download";
  return `attachment; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

interface ByteRange {
  start: number;
  end: number;
}

function parseRange(header: string, size: number): ByteRange | "invalid" | null {
  if (size <= 0) return "invalid";
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, rawStart = "", rawEnd = ""] = match;
  if (rawStart === "" && rawEnd === "") return "invalid";
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Number(rawEnd);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size)
    return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

/** Streams a private recording file with Range support (video seeking) and optional download name. */
export async function serveRecordingFile(
  request: Request,
  path: string,
  download: string | null,
): Promise<Response> {
  const target = resolveRecordingPath(path);
  if (!target) return new Response("Not found", { status: 404 });
  let size: number;
  try {
    await ensureNoSymlink(target.file);
    const info = await lstat(target.file);
    if (!info.isFile()) return new Response("Not found", { status: 404 });
    size = info.size;
  } catch {
    return new Response("Not found", { status: 404 });
  }

  const headers = new Headers({
    "Content-Type": contentTypeFor(target.parsed.name),
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": download ? contentDisposition(download) : "inline",
  });

  const rangeHeader = request.headers.get("range");
  let range: ByteRange | null = null;
  if (rangeHeader) {
    const parsed = parseRange(rangeHeader, size);
    if (parsed === "invalid") {
      headers.set("Content-Range", `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    range = parsed;
  }

  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  const length = size === 0 ? 0 : end - start + 1;
  headers.set("Content-Length", String(length));
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);

  if (request.method === "HEAD" || length === 0) {
    return new Response(null, { status: range ? 206 : 200, headers });
  }
  const nodeStream = createReadStream(target.file, { start, end });
  const stream = Readable.toWeb(nodeStream) as unknown as ReadableStream;
  return new Response(stream, { status: range ? 206 : 200, headers });
}
