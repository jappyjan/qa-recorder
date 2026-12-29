import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { SessionClockData } from "./log-clock";
import { MAX_LOG_LINES_PER_FILE, sanitizeStoredLogEvent, type LogViewEvent } from "./log-query";
import { MAX_SESSION_LOG_BYTES, type LogChunkSummary } from "./log-schema";
import { ensureNoSymlink, parseLogPath, resolveRecordingPath } from "./storage.server";

export interface ScanLogChunksOptions {
  chunks: LogChunkSummary[];
  clock: SessionClockData | null;
  maxBytes?: number;
  /** Return false to stop scanning early (bounded work). */
  onEvent: (event: LogViewEvent) => boolean | void | Promise<boolean | void>;
}

export interface ScanLogChunksResult {
  scannedChunks: number;
  scannedBytes: number;
  malformedLines: number;
  truncated: boolean;
}

async function readableLogChunk(sessionId: string, path: string): Promise<string | null> {
  const parsed = parseLogPath(path);
  if (!parsed || parsed.sessionId !== sessionId) return null;
  const target = resolveRecordingPath(path);
  if (!target) return null;
  try {
    await ensureNoSymlink(target.file);
    const info = await lstat(target.file);
    return info.isFile() ? target.file : null;
  } catch {
    return null;
  }
}

/** Streams NDJSON chunks line by line, never loading a whole session's logs into memory. */
export async function scanLogChunks(
  sessionId: string,
  options: ScanLogChunksOptions,
): Promise<ScanLogChunksResult> {
  const maxBytes = options.maxBytes ?? MAX_SESSION_LOG_BYTES;
  let scannedChunks = 0;
  let scannedBytes = 0;
  let malformedLines = 0;
  let truncated = false;
  let stop = false;

  outer: for (const chunk of options.chunks) {
    const file = await readableLogChunk(sessionId, chunk.path);
    if (!file) continue;
    scannedChunks += 1;
    const stream = createReadStream(file, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let lineNumber = 0;
    try {
      for await (const line of lines) {
        lineNumber += 1;
        if (lineNumber > MAX_LOG_LINES_PER_FILE) {
          truncated = true;
          break;
        }
        if (line.trim() === "") continue;
        const bytes = Buffer.byteLength(line, "utf8") + 1;
        if (scannedBytes + bytes > maxBytes) {
          truncated = true;
          break outer;
        }
        scannedBytes += bytes;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          malformedLines += 1;
          continue;
        }
        const event = sanitizeStoredLogEvent(parsed, {
          chunkId: chunk.id,
          line: lineNumber,
          chunkReceivedAt: chunk.received_at,
          clock: options.clock,
        });
        if (!event) {
          malformedLines += 1;
          continue;
        }
        const keepGoing = await options.onEvent(event);
        if (keepGoing === false) {
          stop = true;
          break outer;
        }
      }
    } catch {
      // A vanished or unreadable chunk must not fail the whole read.
      malformedLines += 1;
    } finally {
      lines.close();
      stream.destroy();
    }
    if (stop) break;
  }

  return { scannedChunks, scannedBytes, malformedLines, truncated };
}

/** Reads and sanitizes one event at a 1-based line number from a chunk. */
export async function readLogEventAtLine(
  sessionId: string,
  chunk: LogChunkSummary,
  lineNumber: number,
  clock: SessionClockData | null,
): Promise<LogViewEvent | null> {
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1 || lineNumber > MAX_LOG_LINES_PER_FILE) {
    return null;
  }
  const file = await readableLogChunk(sessionId, chunk.path);
  if (!file) return null;
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let current = 0;
  try {
    for await (const line of lines) {
      current += 1;
      if (current === lineNumber) {
        if (line.trim() === "") return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return null;
        }
        return sanitizeStoredLogEvent(parsed, {
          chunkId: chunk.id,
          line: lineNumber,
          chunkReceivedAt: chunk.received_at,
          clock,
        });
      }
      if (current > lineNumber) break;
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  return null;
}
