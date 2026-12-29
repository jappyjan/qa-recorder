// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSessionCookieForTest } from "./test-helpers";
import { handleFileApi } from "@/lib/files.server";
import { handleIngestRequest, parseIngestPath } from "@/lib/ingest.server";
import { FixedWindowRateLimiter } from "@/lib/log-rate-limit";
import {
  LogPayloadError,
  MAX_INGEST_EVENTS,
  MAX_INGEST_LINE_BYTES,
  parseLogPayload,
  serializeLogEvents,
} from "@/lib/log-schema";
import {
  contentTypeFor,
  listLogFiles,
  logChunkPath,
  parseLogPath,
  parseRecordingPath,
  readLogFile,
  removeSessionDirectory,
  writeRecordingFile,
} from "@/lib/storage.server";

const SESSION = "11111111-2222-4333-8444-555555555555";
const CHUNK = "0123456789abcdef0123456789abcdef";
let root = "";

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "snag-ingest-test-"));
  process.env["RECORDINGS_DIR"] = root;
  process.env["SESSION_SECRET"] = "ingest-test-secret-0123456789abcdef";
  process.env["APP_URL"] = "http://localhost:3000";
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  delete process.env["RECORDINGS_DIR"];
});

const context = {
  receivedAt: "2026-12-29T10:15:31.000Z",
  clock: {
    startedAt: "2026-12-29T10:15:00.000Z",
    stoppedAt: "2026-12-29T10:16:00.000Z",
    pauses: [{ pausedAt: "2026-12-29T10:15:10.000Z", resumedAt: "2026-12-29T10:15:20.000Z" }],
  },
  defaultSource: "custom" as const,
};

describe("ingest route and CORS preflight", () => {
  it("parses token and source path variants", () => {
    expect(parseIngestPath(new URL("http://localhost/api/ingest"))).toEqual({
      pathToken: null,
      pathSource: null,
      sourceParam: null,
    });
    expect(parseIngestPath(new URL("http://localhost/api/ingest/tok"))).toEqual({
      pathToken: "tok",
      pathSource: null,
      sourceParam: null,
    });
    expect(
      parseIngestPath(new URL("http://localhost/api/ingest/tok/server?source=network")),
    ).toEqual({
      pathToken: "tok",
      pathSource: "server",
      sourceParam: "network",
    });
    expect(() => parseIngestPath(new URL("http://localhost/api/ingest/a/b/c"))).toThrow();
  });

  it("answers OPTIONS with permissive CORS and no credentials", async () => {
    const url = new URL("http://localhost/api/ingest/tok");
    const response = await handleIngestRequest(new Request(url, { method: "OPTIONS" }), url);
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("access-control-allow-methods")).toContain("POST");
    const allowed = response.headers.get("access-control-allow-headers") ?? "";
    expect(allowed).toContain("Authorization");
    expect(allowed).toContain("Content-Type");
    expect(allowed).toContain("X-Snag-Ingest-Key");
    expect(allowed).toContain("X-Snag-Source");
    expect(response.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("rejects missing tokens, unknown methods and malformed paths before touching storage", async () => {
    const url = new URL("http://localhost/api/ingest");
    const post = await handleIngestRequest(new Request(url, { method: "POST", body: "{}" }), url);
    expect(post.status).toBe(401);
    expect(post.headers.get("access-control-allow-origin")).toBe("*");
    expect(await post.json()).toEqual({
      ok: false,
      error: "Unauthorized",
      code: "unauthorized",
    });

    const putUrl = new URL("http://localhost/api/ingest/tok");
    const put = await handleIngestRequest(new Request(putUrl, { method: "PUT" }), putUrl);
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toContain("POST");

    const badUrl = new URL("http://localhost/api/ingest/a/b/c");
    const bad = await handleIngestRequest(new Request(badUrl, { method: "POST" }), badUrl);
    expect(bad.status).toBe(400);
  });
});

describe("ingest payload parsing and limits", () => {
  it("throws request-level errors for too many lines, too-long lines and bad JSON", () => {
    expect(() =>
      parseLogPayload(
        Array.from({ length: MAX_INGEST_EVENTS + 1 }, (_, i) =>
          JSON.stringify({ ts: 1000 + i, message: "x" }),
        ).join("\n"),
        "ndjson",
        context,
      ),
    ).toThrowError(LogPayloadError);
    try {
      parseLogPayload(
        Array.from({ length: MAX_INGEST_EVENTS + 1 }, (_, i) =>
          JSON.stringify({ ts: 1000 + i, message: "x" }),
        ).join("\n"),
        "ndjson",
        context,
      );
    } catch (error) {
      expect((error as LogPayloadError).status).toBe(413);
    }

    try {
      parseLogPayload(
        JSON.stringify({ ts: 1000, message: "x".repeat(MAX_INGEST_LINE_BYTES + 10) }),
        "ndjson",
        context,
      );
      expect.unreachable();
    } catch (error) {
      expect((error as LogPayloadError).status).toBe(413);
    }

    try {
      parseLogPayload("{not json", "json", context);
      expect.unreachable();
    } catch (error) {
      expect((error as LogPayloadError).status).toBe(400);
    }

    try {
      parseLogPayload(
        JSON.stringify(Array.from({ length: MAX_INGEST_EVENTS + 1 }, () => ({}))),
        "json",
        context,
      );
      expect.unreachable();
    } catch (error) {
      expect((error as LogPayloadError).status).toBe(413);
    }
  });

  it("accepts a single JSON object and computes at_ms through the clock", () => {
    const batch = parseLogPayload(
      JSON.stringify({
        ts: "2026-12-29T10:15:31.000Z",
        level: "error",
        message: "boom",
        attrs: { cookie: "a=b", ok: 1 },
      }),
      "json",
      context,
    );
    expect(batch.rejected).toBe(0);
    expect(batch.events).toHaveLength(1);
    // 31s wall - 10s pause = 21s recording time
    expect(batch.events[0]?.atMs).toBe(21_000);
    expect(batch.firstAtMs).toBe(21_000);
    expect(batch.lastAtMs).toBe(21_000);
    expect(batch.events[0]?.attrs).toEqual({ ok: 1 });
    expect(serializeLogEvents(batch.events).endsWith("\n")).toBe(true);
  });
});

describe("fixed-window rate limiter", () => {
  it("limits per key and resets after the window", () => {
    const limiter = new FixedWindowRateLimiter(2, 1000);
    expect(limiter.hit("a", 0)).toBe(0);
    expect(limiter.hit("a", 100)).toBe(0);
    expect(limiter.hit("a", 200)).toBeGreaterThan(0);
    expect(limiter.hit("b", 200)).toBe(0);
    expect(limiter.hit("a", 1000)).toBe(0);
  });

  it("bounds its key map so spoofed keys cannot grow memory without limit", () => {
    const limiter = new FixedWindowRateLimiter(5, 1000, 2);
    expect(limiter.hit("a", 0)).toBe(0);
    expect(limiter.hit("b", 10)).toBe(0);
    expect(limiter.hit("c", 20)).toBe(0);
    // "a" was evicted to stay within maxKeys, so it looks fresh again.
    expect(limiter.hit("a", 30)).toBe(0);
    expect(limiter.hit("a", 40)).toBe(0);
  });

  it("extracts the first forwarded IP safely", async () => {
    const { clientIpFromHeaders } = await import("@/lib/ingest.server");
    expect(clientIpFromHeaders(new Headers({ "x-forwarded-for": "203.0.113.9, 10.0.0.1" }))).toBe(
      "203.0.113.9",
    );
    expect(clientIpFromHeaders(new Headers({ "x-real-ip": "198.51.100.2" }))).toBe("198.51.100.2");
    expect(clientIpFromHeaders(new Headers())).toBe("unknown");
    expect(clientIpFromHeaders(new Headers({ "x-forwarded-for": "bad ip<script>" }))).toBe(
      "badipscript",
    );
  });
});

describe("log storage helpers", () => {
  it("validates log chunk paths and refuses traversal/unsafe names", () => {
    const path = logChunkPath(SESSION, "browser", CHUNK);
    expect(path).toBe(`${SESSION}/logs/browser-${CHUNK}.ndjson`);
    expect(parseRecordingPath(path)).toEqual({
      sessionId: SESSION,
      folder: "logs",
      name: `browser-${CHUNK}.ndjson`,
    });
    expect(parseLogPath(path)).not.toBeNull();
    expect(contentTypeFor("x.ndjson")).toBe("application/x-ndjson");
    expect(parseLogPath(`${SESSION}/logs/browser-${CHUNK}.json`)).toBeNull();
    expect(parseLogPath(`${SESSION}/logs/Bad-${CHUNK}.ndjson`)).toBeNull();
    expect(parseLogPath(`${SESSION}/logs/../${CHUNK}.ndjson`)).toBeNull();
    expect(() => logChunkPath(SESSION, "../bad", CHUNK)).toThrow();
    expect(() => logChunkPath(SESSION, "browser", "../../x")).toThrow();
    expect(() => logChunkPath("NOT-A-UUID", "browser", CHUNK)).toThrow();
  });

  it("writes, lists, reads and removes log chunks, and hides them from the file API", async () => {
    const path = logChunkPath(SESSION, "server", CHUNK);
    await writeRecordingFile(path, '{"ts":"2026-12-29T10:15:30.000Z","message":"hi"}\n');
    expect(await listLogFiles(SESSION)).toEqual([path]);
    expect((await readLogFile(path))?.toString("utf8")).toContain('"hi"');
    expect(await readLogFile(`${SESSION}/logs/server-${"f".repeat(32)}.ndjson`)).toBeNull();

    const cookie = await createSessionCookieForTest("user-a", "a@example.com");
    const url = new URL(`http://localhost/api/files/${path}`);
    const denied = await handleFileApi(new Request(url, { headers: { cookie } }), url);
    expect(denied.status).toBe(400);

    await removeSessionDirectory(SESSION);
    expect(await listLogFiles(SESSION)).toEqual([]);
  });
});
