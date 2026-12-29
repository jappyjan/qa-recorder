import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "./auth-middleware";
import { isValidSessionClock, parseIsoTimestamp } from "./log-clock";
import {
  DEFAULT_LOG_PAGE_LIMIT,
  MAX_LOG_PAGE_LIMIT,
  MAX_LOG_QUERY_CHARS,
  MAX_LOG_TICKS,
  normalizeLogFilters,
} from "./log-query";
import { LOG_LEVELS, LOG_SOURCES } from "./log-schema";

const sessionId = z.uuid();
const tokenId = z.uuid();
const label = z.string().trim().max(120);
const logLevel = z.enum(LOG_LEVELS);
const logSource = z.enum(LOG_SOURCES);
const filtersInput = z
  .object({
    source: logSource.optional(),
    level: logLevel.optional(),
    levels: z.array(logLevel).max(4).optional(),
    query: z.string().trim().max(MAX_LOG_QUERY_CHARS).optional(),
    fromAtMs: z.number().int().min(0).optional(),
    toAtMs: z.number().int().min(0).optional(),
  })
  .refine(
    (value) =>
      value.fromAtMs === undefined || value.toAtMs === undefined || value.fromAtMs <= value.toAtMs,
    { message: "Invalid time window" },
  )
  .optional();
const isoTimestamp = z
  .string()
  .max(40)
  .refine((value) => parseIsoTimestamp(value) !== null, { message: "Invalid timestamp" });

const sessionClockSchema = z
  .object({
    startedAt: isoTimestamp,
    stoppedAt: isoTimestamp.nullable(),
    pauses: z
      .array(
        z.object({
          pausedAt: isoTimestamp,
          resumedAt: isoTimestamp.nullable(),
        }),
      )
      .max(2000),
  })
  .refine(isValidSessionClock, { message: "Invalid session clock" });

const createInput = z.object({ sessionId, label: label.optional() });

async function createTokenForUser(userId: string, sessionIdValue: string, labelValue: string) {
  const { assertSessionOwned } = await import("./data.server");
  const { createIngestTokenRecord } = await import("./logs.server");
  await assertSessionOwned(userId, sessionIdValue);
  return createIngestTokenRecord(userId, sessionIdValue, labelValue);
}

export const createIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => createInput.parse(input))
  .handler(async ({ data, context }) => {
    return createTokenForUser(context.user.id, data.sessionId, data.label ?? "");
  });

export const listIngestTokens = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { listIngestTokensRecord } = await import("./logs.server");
    return { tokens: await listIngestTokensRecord(context.user.id, data.sessionId) };
  });

export const revokeIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, tokenId }).parse(input))
  .handler(async ({ data, context }) => {
    const { revokeIngestTokenRecord } = await import("./logs.server");
    await revokeIngestTokenRecord(context.user.id, data.sessionId, data.tokenId);
  });

/** Revokes an existing token and returns a fresh one for the same session (plaintext shown once). */
export const rotateIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, tokenId, label: label.optional() }).parse(input))
  .handler(async ({ data, context }) => {
    const { rotateIngestTokenRecord } = await import("./logs.server");
    return rotateIngestTokenRecord(context.user.id, data.sessionId, data.tokenId, data.label);
  });

export const saveSessionClock = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        clock: sessionClockSchema,
        revision: z.number().int().min(0).max(1_000_000_000).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { saveSessionClockRecord } = await import("./logs.server");
    const saved = await saveSessionClockRecord(
      context.user.id,
      data.sessionId,
      data.clock,
      data.revision,
    );
    return { saved };
  });

export const getSessionClock = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { getSessionClockRecord } = await import("./logs.server");
    return { clock: await getSessionClockRecord(context.user.id, data.sessionId) };
  });

export const listLogChunks = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { listLogChunksRecord } = await import("./logs.server");
    return { chunks: await listLogChunksRecord(context.user.id, data.sessionId) };
  });

const getSessionLogsInput = z.object({
  sessionId,
  filters: filtersInput,
  cursor: z.string().max(1024).nullable().optional(),
  limit: z.number().int().min(1).max(MAX_LOG_PAGE_LIMIT).optional(),
});

export const getSessionLogs = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => getSessionLogsInput.parse(input))
  .handler(async ({ data, context }) => {
    const { readSessionLogsRecord } = await import("./logs.server");
    return readSessionLogsRecord(context.user.id, data.sessionId, {
      filters: normalizeLogFilters(data.filters ?? {}),
      cursor: data.cursor ?? null,
      limit: data.limit ?? DEFAULT_LOG_PAGE_LIMIT,
    });
  });

export const getLogTicks = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({ sessionId, limit: z.number().int().min(1).max(MAX_LOG_TICKS).optional() })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { readSessionLogTicksRecord } = await import("./logs.server");
    return readSessionLogTicksRecord(context.user.id, data.sessionId, data.limit ?? MAX_LOG_TICKS);
  });

export const exportSessionLogs = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        filters: filtersInput,
        format: z.enum(["ndjson", "text"]),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { exportSessionLogsRecord } = await import("./logs.server");
    return exportSessionLogsRecord(context.user.id, data.sessionId, {
      filters: normalizeLogFilters(data.filters ?? {}),
      format: data.format,
    });
  });

export const linkLogToIssue = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        issueId: z.uuid(),
        chunkId: z.uuid(),
        line: z.number().int().min(1).max(1_000_000),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { createLogIssueLinkRecord } = await import("./logs.server");
    const link = await createLogIssueLinkRecord(
      context.user.id,
      data.sessionId,
      data.issueId,
      data.chunkId,
      data.line,
    );
    return { link };
  });

export const listLogIssueLinks = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { listLogIssueLinksRecord } = await import("./logs.server");
    return { links: await listLogIssueLinksRecord(context.user.id, data.sessionId) };
  });

export const unlinkLogFromIssue = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, linkId: z.uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    const { unlinkLogIssueRecord } = await import("./logs.server");
    await unlinkLogIssueRecord(context.user.id, data.sessionId, data.linkId);
  });

/** Per-session opt-in (default off): allow bounded, redacted log excerpts in AI checks/summary. */
export const setLogsAiEnabled = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, enabled: z.boolean() }).parse(input))
  .handler(async ({ data, context }) => {
    const { setLogsAiEnabledRecord } = await import("./data.server");
    const enabled = await setLogsAiEnabledRecord(context.user.id, data.sessionId, data.enabled);
    return { enabled };
  });

/** Preview of the exact bounded/redacted log context that AI checks and the summary would receive. */
export const previewLogsAiContext = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        atMs: z.number().int().min(0).max(86_400_000).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { previewLogsAiContextRecord } = await import("./logs.server");
    return previewLogsAiContextRecord(context.user.id, data.sessionId, data.atMs);
  });
