import { randomBytes } from "node:crypto";
import { Transform, Writable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";
import {
  INGEST_RATE_WINDOW_MS,
  INGEST_SESSION_RATE_LIMIT,
  INGEST_TOKEN_RATE_LIMIT,
  LogPayloadError,
  MAX_INGEST_BODY_BYTES,
  MAX_INGEST_DECOMPRESSED_BYTES,
  MAX_SESSION_LOG_BYTES,
  isLogSource,
  parseLogPayload,
  serializeLogEvents,
  type LogSource,
} from "./log-schema";
import { mapWallTimeToAtMs } from "./log-clock";
import { FixedWindowRateLimiter } from "./log-rate-limit";
import {
  authenticateIngestToken,
  getSessionClockBySessionId,
  insertLogChunkRecord,
  sessionLogBytes,
} from "./logs.server";
import { logChunkPath, removeRecordingFile, writeRecordingFile } from "./storage.server";

export const INGEST_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-Snag-Ingest-Key, X-Snag-Source, Content-Encoding",
  "Access-Control-Max-Age": "600",
};

const tokenLimiter = new FixedWindowRateLimiter(INGEST_TOKEN_RATE_LIMIT, INGEST_RATE_WINDOW_MS);
const sessionLimiter = new FixedWindowRateLimiter(INGEST_SESSION_RATE_LIMIT, INGEST_RATE_WINDOW_MS);

/** Test helper: clears in-memory rate-limit buckets. */
export function resetIngestRateLimitsForTest(): void {
  tokenLimiter.reset();
  sessionLimiter.reset();
}

class IngestHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code: string,
    readonly extraHeaders: Record<string, string> = {},
  ) {
    super(message);
    this.name = "IngestHttpError";
  }
}

function corsHeaders(extra: Record<string, string> = {}): Headers {
  const headers = new Headers(INGEST_CORS_HEADERS);
  headers.set("X-Content-Type-Options", "nosniff");
  for (const [key, value] of Object.entries(extra)) headers.set(key, value);
  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  extra: Record<string, string> = {},
): Response {
  const headers = corsHeaders({ "Content-Type": "application/json; charset=utf-8", ...extra });
  return new Response(JSON.stringify(body), { status, headers });
}

function preflightResponse(): Response {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

interface ParsedIngestRequest {
  pathToken: string | null;
  pathSource: string | null;
  sourceParam: string | null;
}

function decodeSegment(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded;
  } catch {
    throw new IngestHttpError(400, "Bad path", "bad_path");
  }
}

/** Parses the segment after `/api/ingest` (`[]`, `[token]`, `[token, source]`, `[token, clock]`). */
export function parseIngestPath(url: URL): ParsedIngestRequest {
  const prefix = "/api/ingest";
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
    throw new IngestHttpError(404, "Not found", "not_found");
  }
  const remainder = url.pathname.slice(prefix.length).replace(/^\/+/, "").replace(/\/+$/, "");
  if (remainder === "") {
    return { pathToken: null, pathSource: null, sourceParam: null };
  }
  const segments = remainder.split("/").map(decodeSegment);
  if (segments.length > 2 || segments.some((part) => part === "" || part.includes("/"))) {
    throw new IngestHttpError(400, "Bad path", "bad_path");
  }
  return {
    pathToken: segments[0] ?? null,
    pathSource: segments.length === 2 ? (segments[1] ?? null) : null,
    sourceParam: url.searchParams.get("source"),
  };
}

function tokenFromHeaders(headers: Headers): string | null {
  const authorization = headers.get("authorization");
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  const key = headers.get("x-snag-ingest-key");
  if (key?.trim()) return key.trim();
  return null;
}

function parseSource(value: string | null, label: string): LogSource | null {
  if (value === null || value.trim() === "") return null;
  const source = value.trim().toLowerCase();
  if (!isLogSource(source)) {
    throw new IngestHttpError(400, `Invalid ${label} source`, "invalid_source");
  }
  return source;
}

async function readBoundedBody(request: Request, encoding: string): Promise<Buffer> {
  if (!request.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let compressed = 0;
  let decompressed = 0;

  const source = Readable.fromWeb(request.body as unknown as NodeReadableStream);
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressed += chunk.length;
      if (compressed > MAX_INGEST_BODY_BYTES) {
        callback(new IngestHttpError(413, "Request body is too large", "body_too_large"));
        return;
      }
      callback(null, chunk);
    },
  });
  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      decompressed += chunk.length;
      if (decompressed > MAX_INGEST_DECOMPRESSED_BYTES) {
        callback(new IngestHttpError(413, "Decompressed body is too large", "body_too_large"));
        return;
      }
      chunks.push(Buffer.from(chunk));
      callback();
    },
  });

  try {
    if (encoding === "gzip") {
      await pipeline(source, counter, createGunzip(), collector);
    } else {
      await pipeline(source, counter, collector);
    }
  } catch (error) {
    if (error instanceof IngestHttpError) throw error;
    if (encoding === "gzip") {
      throw new IngestHttpError(400, "Invalid gzip body", "invalid_encoding");
    }
    throw new IngestHttpError(400, "Could not read request body", "invalid_body");
  }
  return Buffer.concat(chunks);
}

function parseContentType(request: Request): "ndjson" | "json" {
  const header = request.headers.get("content-type") ?? "";
  const mime = header.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/x-ndjson" || mime === "application/ndjson") return "ndjson";
  if (mime === "application/json") return "json";
  throw new IngestHttpError(
    415,
    "Expected application/x-ndjson or application/json",
    "unsupported_media_type",
  );
}

function parseContentEncoding(request: Request): "identity" | "gzip" {
  const header = (request.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (!header || header === "identity") return "identity";
  if (header === "gzip" || header === "x-gzip") return "gzip";
  throw new IngestHttpError(415, "Unsupported content encoding", "unsupported_encoding");
}

function checkContentLength(request: Request): void {
  const raw = request.headers.get("content-length");
  if (!raw) return;
  const length = Number(raw);
  if (!Number.isFinite(length) || length < 0) return;
  if (length > MAX_INGEST_BODY_BYTES) {
    throw new IngestHttpError(413, "Request body is too large", "body_too_large");
  }
}

/**
 * Raw HTTP handler for `/api/ingest*` (called before TanStack Start SSR).
 * Requires a per-session write token, never a browser session cookie.
 */
export async function handleIngestRequest(request: Request, url: URL): Promise<Response> {
  try {
    if (request.method === "OPTIONS") return preflightResponse();

    const parsed = parseIngestPath(url);
    const isClock =
      request.method === "GET" &&
      (parsed.pathToken === null || parsed.pathSource === "clock" || parsed.pathSource === null);
    if (request.method !== "POST" && !isClock) {
      const allow = isClock ? "GET, OPTIONS" : "POST, OPTIONS";
      return jsonResponse(
        405,
        { ok: false, error: "Method not allowed", code: "method_not_allowed" },
        { Allow: allow },
      );
    }

    const headerToken = tokenFromHeaders(request.headers);
    const pathToken =
      isClock && parsed.pathToken === "clock" && headerToken ? null : parsed.pathToken;
    const token = pathToken ?? headerToken;
    if (!token) {
      return jsonResponse(401, { ok: false, error: "Unauthorized", code: "unauthorized" });
    }
    const auth = await authenticateIngestToken(token);
    if (!auth) {
      return jsonResponse(401, { ok: false, error: "Unauthorized", code: "unauthorized" });
    }

    const now = Date.now();
    const tokenWait = tokenLimiter.hit(auth.tokenId, now);
    if (tokenWait > 0) {
      return jsonResponse(
        429,
        { ok: false, error: "Too many requests", code: "rate_limited" },
        { "Retry-After": String(tokenWait) },
      );
    }
    const sessionWait = sessionLimiter.hit(auth.sessionId, now);
    if (sessionWait > 0) {
      return jsonResponse(
        429,
        { ok: false, error: "Too many requests", code: "rate_limited" },
        { "Retry-After": String(sessionWait) },
      );
    }

    if (isClock) {
      const clock = await getSessionClockBySessionId(auth.sessionId);
      const serverTimeMs = Date.now();
      return jsonResponse(
        200,
        {
          ok: true,
          hasClock: clock !== null,
          clock,
          serverTime: new Date(serverTimeMs).toISOString(),
          nowAtMs: mapWallTimeToAtMs(clock, serverTimeMs),
        },
        { "Cache-Control": "no-store" },
      );
    }

    if (request.method !== "POST") {
      return jsonResponse(
        405,
        { ok: false, error: "Method not allowed", code: "method_not_allowed" },
        { Allow: "POST, OPTIONS" },
      );
    }

    if (parsed.pathSource === "clock") {
      throw new IngestHttpError(400, "Invalid path source", "invalid_source");
    }
    const routeSource =
      parseSource(parsed.pathSource, "path") ??
      parseSource(request.headers.get("x-snag-source"), "header") ??
      parseSource(parsed.sourceParam, "query") ??
      "custom";

    const format = parseContentType(request);
    const encoding = parseContentEncoding(request);
    checkContentLength(request);

    const usedBytes = await sessionLogBytes(auth.sessionId);
    if (usedBytes >= MAX_SESSION_LOG_BYTES) {
      return jsonResponse(413, {
        ok: false,
        error: "Log storage quota exceeded",
        code: "quota_exceeded",
      });
    }

    const bodyBuffer = await readBoundedBody(request, encoding);
    const body = bodyBuffer.toString("utf8");
    if (!body.trim()) {
      throw new IngestHttpError(400, "Empty body", "empty_body");
    }

    const clock = await getSessionClockBySessionId(auth.sessionId);
    const receivedAt = new Date().toISOString();
    const batch = parseLogPayload(body, format, {
      receivedAt,
      clock,
      defaultSource: routeSource,
    });

    if (batch.events.length === 0) {
      return jsonResponse(200, {
        ok: true,
        accepted: 0,
        rejected: batch.rejected,
        chunkId: null,
        bytes: 0,
      });
    }

    const ndjson = serializeLogEvents(batch.events);
    const bytes = Buffer.byteLength(ndjson, "utf8");
    if (usedBytes + bytes > MAX_SESSION_LOG_BYTES) {
      return jsonResponse(413, {
        ok: false,
        error: "Log storage quota exceeded",
        code: "quota_exceeded",
      });
    }

    const chunkSource = batch.events[0]?.source ?? routeSource;
    const chunkId = randomBytes(16).toString("hex");
    const path = logChunkPath(auth.sessionId, chunkSource, chunkId);
    await writeRecordingFile(path, ndjson);
    let inserted: { id: string; path: string; receivedAt: string };
    try {
      inserted = await insertLogChunkRecord({
        sessionId: auth.sessionId,
        source: chunkSource,
        chunkId,
        firstTs: batch.firstTs,
        lastTs: batch.lastTs,
        firstAtMs: batch.firstAtMs,
        lastAtMs: batch.lastAtMs,
        bytes,
        eventCount: batch.events.length,
        errorCount: batch.rejected,
      });
    } catch (error) {
      await removeRecordingFile(path).catch(() => undefined);
      throw error;
    }

    return jsonResponse(200, {
      ok: true,
      accepted: batch.events.length,
      rejected: batch.rejected,
      chunkId,
      bytes,
      chunkPath: inserted.path,
    });
  } catch (error) {
    if (error instanceof LogPayloadError) {
      return jsonResponse(error.status, { ok: false, error: error.message, code: error.code });
    }
    if (error instanceof IngestHttpError) {
      return jsonResponse(
        error.status,
        { ok: false, error: error.message, code: error.code },
        error.extraHeaders,
      );
    }
    console.error("Ingest request failed", error);
    return jsonResponse(500, { ok: false, error: "Ingest failed", code: "internal_error" });
  }
}
