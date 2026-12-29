import { mkdirSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { FileStore } from "@tus/file-store";
import { Server } from "@tus/server";
import { viewerFromCookieHeader, viewerFromRequest, appUrl } from "./auth.server";
import { sessionBelongsTo } from "./data.server";
import {
  OAUTH_SCOPE,
  authenticateOAuthAccessToken,
  bearerChallenge,
  parseBearerHeader,
  publicBaseUrl,
  verifyFileSignature,
} from "./oauth.server";
import {
  ensureNoSymlink,
  parseRecordingPath,
  receiveRecordingFile,
  recordingsDir,
  removeRecordingFile,
  resolveRecordingPath,
  serveRecordingFile,
} from "./storage.server";

const MAX_TUS_SIZE = Math.floor(2.5 * 1024 * 1024 * 1024);
/** Abandoned partial uploads are removed after a day. */
export const TUS_EXPIRATION_MS = 24 * 60 * 60 * 1000;
const TUS_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function tusDir(): string {
  return join(recordingsDir(), ".tus");
}

function tusError(statusCode: number, body: string) {
  return Object.assign(new Error(body), { status_code: statusCode, body });
}

async function tusUser(request: Request) {
  const viewer = await viewerFromCookieHeader(request.headers.get("cookie"));
  if (!viewer) throw tusError(401, "Unauthorized");
  return viewer;
}

async function tusObjectCheck(store: FileStore, uploadId: string, userId: string) {
  const upload = await store.getUpload(uploadId).catch(() => null);
  if (!upload) return;
  const objectName = upload.metadata?.["objectName"] ?? "";
  const parsed = parseRecordingPath(objectName);
  if (!parsed || (parsed.folder !== "media" && parsed.folder !== "parts")) {
    throw tusError(403, "Invalid upload target");
  }
  if (!(await sessionBelongsTo(userId, parsed.sessionId))) {
    throw tusError(403, "Upload target is not yours");
  }
}

let tusServer: Server | undefined;

function getTusServer(): Server {
  if (tusServer) return tusServer;
  const directory = tusDir();
  mkdirSync(directory, { recursive: true });
  const store = new FileStore({
    directory,
    expirationPeriodInMilliseconds: TUS_EXPIRATION_MS,
  });
  tusServer = new Server({
    path: "/files",
    datastore: store,
    maxSize: MAX_TUS_SIZE,
    respectForwardedHeaders: true,
    generateUrl: (req, { id }) => {
      let base: string;
      try {
        base = appUrl();
      } catch {
        base = new URL(req.url).origin;
      }
      return `${base}/files/${id}`;
    },
    onIncomingRequest: async (req, uploadId) => {
      const viewer = await tusUser(req as unknown as Request);
      if (req.method === "POST" || !uploadId) return;
      await tusObjectCheck(store, uploadId, viewer.userId);
    },
    onUploadCreate: async (req, upload) => {
      const viewer = await tusUser(req as unknown as Request);
      const objectName = upload.metadata?.["objectName"] ?? "";
      const parsed = parseRecordingPath(objectName);
      if (!parsed || (parsed.folder !== "media" && parsed.folder !== "parts")) {
        throw tusError(403, "Invalid upload target");
      }
      if (!(await sessionBelongsTo(viewer.userId, parsed.sessionId))) {
        throw tusError(403, "Upload target is not yours");
      }
    },
    onUploadFinish: async (_req, upload) => {
      const objectName = upload.metadata?.["objectName"] ?? "";
      const target = resolveRecordingPath(objectName);
      if (!target || (target.parsed.folder !== "media" && target.parsed.folder !== "parts")) {
        throw tusError(403, "Invalid upload target");
      }
      const source = join(directory, upload.id);
      try {
        await ensureNoSymlink(source);
        await ensureNoSymlink(target.file);
        await mkdir(join(recordingsDir(), target.parsed.sessionId, target.parsed.folder), {
          recursive: true,
        });
        await ensureNoSymlink(target.file);
        await rename(source, target.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EXDEV") {
          await copyFile(source, target.file);
          await unlink(source).catch(() => undefined);
        } else {
          throw error;
        }
      }
      await unlink(join(directory, `${upload.id}.json`)).catch(() => undefined);
    },
  });
  return tusServer;
}

/** Deletes partial TUS uploads older than TUS_EXPIRATION_MS (completed uploads are already moved). */
export async function sweepExpiredTusUploads(): Promise<number> {
  return getTusServer().cleanUpExpiredUploads();
}

let sweepTimer: NodeJS.Timeout | undefined;

/** Runs one sweep at startup and then hourly; the timer does not keep the process alive. */
export function startTusMaintenance(): void {
  if (sweepTimer) return;
  void sweepExpiredTusUploads().catch((error) => {
    console.error("Could not clean up expired uploads", error);
  });
  sweepTimer = setInterval(() => {
    void sweepExpiredTusUploads().catch((error) => {
      console.error("Could not clean up expired uploads", error);
    });
  }, TUS_SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

export async function handleTusRequest(request: Request): Promise<Response> {
  try {
    return await getTusServer().handleWeb(request);
  } catch (error) {
    console.error("TUS request failed", error);
    return new Response("Upload service error", { status: 500 });
  }
}

function decodeSegments(raw: string): string[] | null {
  try {
    const segments = raw.split("/").map((part) => decodeURIComponent(part));
    if (segments.length !== 3) return null;
    if (segments.some((part) => part === "" || part === "." || part === ".." || part.includes("/")))
      return null;
    return segments;
  } catch {
    return null;
  }
}

/**
 * GET/HEAD/DELETE/PUT for `<sessionId>/(parts|media|shots)/<name>`.
 * Signed-in users use the session cookie (all methods); an OAuth bearer token or a short-lived
 * signed URL may only GET/HEAD (read-only).
 */
export async function handleFileApi(request: Request, url: URL): Promise<Response> {
  const baseUrl = publicBaseUrl(url);
  const unauthorized = () =>
    new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": bearerChallenge(baseUrl),
        "Cache-Control": "no-store",
      },
    });

  const prefix = "/api/files/";
  if (!url.pathname.startsWith(prefix)) return new Response("Not found", { status: 404 });
  const raw = url.pathname.slice(prefix.length).replace(/\/+$/, "");
  const segments = decodeSegments(raw);
  if (!segments) return new Response("Bad path", { status: 400 });
  const path = segments.join("/");
  const parsed = parseRecordingPath(path);
  if (!parsed || parsed.folder === "logs") return new Response("Bad path", { status: 400 });

  const viewer = await viewerFromRequest(request);
  let userId: string | null = viewer?.userId ?? null;
  let signedOnly = false;
  if (!userId) {
    const authorization = request.headers.get("authorization");
    if (authorization !== null) {
      const token = parseBearerHeader(authorization);
      if (!token) return unauthorized();
      const auth = await authenticateOAuthAccessToken(token);
      if (!auth || !auth.scope.split(/\s+/).includes(OAUTH_SCOPE)) return unauthorized();
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Bearer tokens are read-only", {
          status: 403,
          headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
        });
      }
      userId = auth.userId;
    } else {
      const expires = url.searchParams.get("expires");
      const sig = url.searchParams.get("sig");
      if (expires === null && sig === null) return unauthorized();
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Signed URLs are read-only", {
          status: 403,
          headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
        });
      }
      if (!verifyFileSignature(path, expires, sig)) return unauthorized();
      signedOnly = true;
    }
  }

  if (!signedOnly) {
    if (!userId) return unauthorized();
    const owned = await sessionBelongsTo(userId, parsed.sessionId);
    if (!owned) return new Response("Not found", { status: 404 });
  }

  try {
    switch (request.method) {
      case "GET":
      case "HEAD": {
        const download = url.searchParams.get("download");
        return await serveRecordingFile(request, path, request.method === "GET" ? download : null);
      }
      case "PUT": {
        if (parsed.folder !== "shots" && parsed.folder !== "parts") {
          return new Response("Method not allowed", { status: 405 });
        }
        const size = await receiveRecordingFile(path, request.body);
        return Response.json({ ok: true, path, size });
      }
      case "DELETE": {
        await removeRecordingFile(path);
        return new Response(null, { status: 204 });
      }
      default:
        return new Response("Method not allowed", { status: 405 });
    }
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status === 413) return new Response("File too large", { status: 413 });
    if (status === 400) return new Response("Bad request", { status: 400 });
    if (status === 403) return new Response("Forbidden", { status: 403 });
    console.error("File request failed", error);
    return new Response("File request failed", { status: 500 });
  }
}

/** Removes unfinished TUS uploads (partial bytes + metadata) that belonged to a deleted session. */
export async function removeTusUploadsForSession(sessionId: string): Promise<void> {
  const directory = tusDir();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(await readFile(join(directory, name), "utf8")) as {
        metadata?: Record<string, string | null>;
      };
      const objectName = meta.metadata?.["objectName"];
      if (typeof objectName !== "string" || !objectName.startsWith(`${sessionId}/`)) continue;
      const id = name.slice(0, -".json".length);
      await unlink(join(directory, id)).catch(() => undefined);
      await unlink(join(directory, name)).catch(() => undefined);
    } catch {
      // Ignore unreadable metadata files.
    }
  }
}
