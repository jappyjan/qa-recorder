import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Json } from "./domain";
import { requireUser } from "./auth-middleware";
import { issueFieldsSchema, issueRegionSchema } from "./issue-schema";

const sessionId = z.uuid();
const issueId = z.uuid();
const clientUuid = z.uuid().transform((value) => value.toLowerCase());

const folder = z.enum(["parts", "media", "shots"]);

export const getSessions = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        page: z.number().int().min(1).default(1),
        perPage: z.number().int().min(1).max(100).default(30),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { listSessions } = await import("./data.server");
    return listSessions(context.user.id, data.page, data.perPage);
  });

export const getSessionBundleFn = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { getSessionBundle } = await import("./data.server");
    return getSessionBundle(context.user.id, data.sessionId);
  });

export const createIssue = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        fields: issueFieldsSchema,
        atMs: z.number().int().min(0),
        region: issueRegionSchema,
        screenshotPath: z.string().max(300).nullable().optional(),
        clientKey: clientUuid.optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { createIssueRecord } = await import("./data.server");
    const { parseRecordingPath } = await import("./storage.server");
    if (data.screenshotPath) {
      const parsed = parseRecordingPath(data.screenshotPath);
      if (!parsed || parsed.sessionId !== data.sessionId || parsed.folder !== "shots") {
        throw Object.assign(new Error("Invalid screenshot path"), { statusCode: 400 });
      }
    }
    const issue = await createIssueRecord(context.user.id, {
      sessionId: data.sessionId,
      ...data.fields,
      source: "user",
      atMs: data.atMs,
      region: (data.region ?? null) as Json | null,
      screenshotPath: data.screenshotPath ?? null,
      clientKey: data.clientKey ?? null,
    });
    return { id: issue.id };
  });

export const updateIssue = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ issueId, fields: issueFieldsSchema.partial() }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { updateIssueRecord } = await import("./data.server");
    await updateIssueRecord(context.user.id, data.issueId, data.fields);
  });

export const setIssueStatus = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({ issueIds: z.array(issueId).min(1).max(500), status: z.enum(["open", "dismissed"]) })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { setIssuesStatus } = await import("./data.server");
    await setIssuesStatus(context.user.id, data.issueIds, data.status);
  });

export const mergeIssuesFn = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ keepId: issueId, dropIds: z.array(issueId).min(1).max(500) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { mergeIssueRecords } = await import("./data.server");
    await mergeIssueRecords(context.user.id, data.keepId, data.dropIds);
  });

export const separateSightingFn = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sightingId: z.uuid() }).parse(input))
  .handler(async ({ data, context }) => {
    const { separateSightingRecord } = await import("./data.server");
    await separateSightingRecord(context.user.id, data.sightingId);
  });

export const deleteSessionFn = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { assertSessionOwned, deleteSessionRecord } = await import("./data.server");
    const { removeSessionDirectory } = await import("./storage.server");
    const { removeTusUploadsForSession } = await import("./files.server");
    await assertSessionOwned(context.user.id, data.sessionId);
    await removeSessionDirectory(data.sessionId);
    await removeTusUploadsForSession(data.sessionId);
    await deleteSessionRecord(context.user.id, data.sessionId);
    // Remove anything an in-flight ingest recreated before it observed the
    // deleted session; such a request cleans up its own file on session-missing.
    await removeSessionDirectory(data.sessionId).catch(() => undefined);
  });

/* ---------- recorder ---------- */

export const createSession = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        id: clientUuid.optional(),
        title: z.string().trim().min(1).max(500),
        brief: z.string().max(10_000).default(""),
        language: z.string().max(40).default("en"),
        surface: z.string().max(40).nullable().optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { createSessionRecord } = await import("./data.server");
    const id = await createSessionRecord(context.user.id, {
      id: data.id ?? null,
      title: data.title,
      brief: data.brief,
      language: data.language,
      surface: data.surface ?? null,
    });
    return { id };
  });

export const addMarker = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({ sessionId, atMs: z.number().int().min(0), clientKey: clientUuid.optional() })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { addMarkerRecord } = await import("./data.server");
    const id = await addMarkerRecord(
      context.user.id,
      data.sessionId,
      data.atMs,
      data.clientKey ?? null,
    );
    return { id };
  });

export const setSessionStatus = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        status: z.enum(["recording", "processing", "ready"]),
        durationMs: z.number().int().min(0).optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { setSessionStatus: update } = await import("./data.server");
    await update(context.user.id, data.sessionId, data.status, data.durationMs);
  });

export const getLiveState = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { getLiveState: query } = await import("./data.server");
    return query(context.user.id, data.sessionId);
  });

export const getSessionMedia = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { getSessionMedia: query } = await import("./data.server");
    return query(context.user.id, data.sessionId);
  });

export const upsertMediaFile = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        sessionId,
        track: z.string().min(1).max(120),
        kind: z.enum(["video", "audio"]),
        label: z.string().max(300),
        path: z.string().max(300),
        mimeType: z.string().max(120),
        sizeBytes: z.number().int().min(0),
        durationMs: z.number().int().min(0),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { upsertMediaRecord } = await import("./data.server");
    const { parseRecordingPath } = await import("./storage.server");
    const parsed = parseRecordingPath(data.path);
    if (!parsed || parsed.sessionId !== data.sessionId || parsed.folder !== "media") {
      throw Object.assign(new Error("Invalid media path"), { statusCode: 400 });
    }
    await upsertMediaRecord(context.user.id, data.sessionId, {
      track: data.track,
      kind: data.kind,
      label: data.label,
      path: data.path,
      mimeType: data.mimeType,
      sizeBytes: data.sizeBytes,
      durationMs: data.durationMs,
    });
  });

export const markSessionReady = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ sessionId, durationMs: z.number().int().min(0) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { markSessionReady: mark } = await import("./data.server");
    await mark(context.user.id, data.sessionId, data.durationMs);
  });

export const listRecordingFiles = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, folder }).parse(input))
  .handler(async ({ data, context }) => {
    const { assertSessionOwned } = await import("./data.server");
    const { listRecordingFolder } = await import("./storage.server");
    await assertSessionOwned(context.user.id, data.sessionId);
    return listRecordingFolder(data.sessionId, data.folder);
  });

export const removeRecordingFiles = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ sessionId, paths: z.array(z.string().max(300)).max(2000) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { assertSessionOwned } = await import("./data.server");
    const { parseRecordingPath, removeRecordingFile } = await import("./storage.server");
    await assertSessionOwned(context.user.id, data.sessionId);
    for (const path of data.paths) {
      const parsed = parseRecordingPath(path);
      if (!parsed || parsed.sessionId !== data.sessionId || parsed.folder === "logs") {
        throw Object.assign(new Error("Invalid path"), { statusCode: 400 });
      }
    }
    for (const path of data.paths) await removeRecordingFile(path);
  });
