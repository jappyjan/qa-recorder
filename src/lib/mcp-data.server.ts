import { lstat, readFile } from "node:fs/promises";
import { getSql, jsonValue, toNumber, toNumberOrNull, toText } from "./db.server";
import { sessionBelongsTo } from "./data.server";
import { buildSignedFileUrl } from "./oauth.server";
import {
  contentTypeFor,
  ensureNoSymlink,
  parseRecordingPath,
  resolveRecordingPath,
} from "./storage.server";

type Raw = Record<string, unknown>;

/** A controlled, user-safe tool error (never includes internals). */
export class ToolError extends Error {}

export const MAX_INLINE_SCREENSHOT_BYTES = 4 * 1024 * 1024;

const str = (value: unknown, fallback = ""): string =>
  value === null || value === undefined ? fallback : toText(value);
const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : toText(value);
const json = (value: unknown): unknown =>
  value === null || value === undefined ? null : jsonValue(value);

function likePattern(query: string): string {
  // Escape LIKE wildcards so user search text is matched literally (ESCAPE '!').
  return `%${query.trim().replace(/[!%_]/g, "!$&")}%`;
}

async function requireOwnedSession(userId: string, sessionId: string): Promise<void> {
  if (!(await sessionBelongsTo(userId, sessionId))) throw new ToolError("Session not found");
}

async function requireOwnedIssue(userId: string, issueId: string): Promise<void> {
  const sql = await getSql();
  const rows = await sql`
    SELECT 1 FROM issues i JOIN sessions s ON s.id = i.session_id
    WHERE i.id = ${issueId}::uuid AND s.user_id = ${userId} LIMIT 1
  `;
  if (!rows[0]) throw new ToolError("Issue not found");
}

/* ---------- sessions ---------- */

export interface ListSessionsInput {
  query?: string | undefined;
  status?: "recording" | "processing" | "ready" | undefined;
  limit: number;
  offset: number;
  order: "newest" | "oldest";
}

export async function listSessionsForMcp(userId: string, input: ListSessionsInput) {
  const sql = await getSql();
  const query = input.query?.trim() ?? "";
  const status = input.status ?? null;
  const order = input.order === "oldest" ? sql`ASC` : sql`DESC`;
  const filters = sql`
    WHERE s.user_id = ${userId}
    ${status ? sql`AND s.status = ${status}` : sql``}
    ${
      query
        ? sql`AND (
            s.title ILIKE ${likePattern(query)} ESCAPE '!'
            OR s.brief ILIKE ${likePattern(query)} ESCAPE '!'
            OR COALESCE(s.summary, '') ILIKE ${likePattern(query)} ESCAPE '!'
          )`
        : sql``
    }
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT s.id, s.title, s.brief, s.status, s.surface, s.language, s.duration_ms,
        s.summary, s.created_at, s.updated_at,
        (SELECT count(*)::int FROM issues i WHERE i.session_id = s.id AND i.status = 'open') AS open_issues,
        (SELECT count(*)::int FROM issues i WHERE i.session_id = s.id) AS issue_count
      FROM sessions s
      ${filters}
      ORDER BY s.created_at ${order}, s.id ${order}
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total FROM sessions s ${filters}
    `,
  ]);
  return {
    total: toNumber(counted[0]?.total),
    sessions: rows.map((row) => ({
      id: str(row["id"]),
      title: str(row["title"]),
      brief: str(row["brief"]),
      status: str(row["status"], "recording"),
      surface: nullableStr(row["surface"]),
      language: str(row["language"], "en"),
      duration_ms: toNumber(row["duration_ms"]),
      summary: nullableStr(row["summary"]),
      open_issues: toNumber(row["open_issues"]),
      issue_count: toNumber(row["issue_count"]),
      created_at: str(row["created_at"]),
      updated_at: str(row["updated_at"]),
    })),
  };
}

export async function getSessionForMcp(userId: string, sessionId: string) {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT s.id, s.title, s.brief, s.status, s.surface, s.language, s.duration_ms,
      s.summary, s.ai_checks, s.ai_input_tokens, s.ai_output_tokens, s.ai_speech_ms,
      s.ai_cost_usd, s.created_at, s.updated_at,
      (SELECT count(*)::int FROM issues i WHERE i.session_id = s.id) AS issue_count,
      (SELECT count(*)::int FROM issues i WHERE i.session_id = s.id AND i.status = 'open') AS open_issue_count,
      (SELECT count(*)::int FROM issue_sightings x WHERE x.session_id = s.id) AS sighting_count,
      (SELECT count(*)::int FROM questions x WHERE x.session_id = s.id) AS question_count,
      (SELECT count(*)::int FROM markers x WHERE x.session_id = s.id) AS marker_count,
      (SELECT count(*)::int FROM transcript_segments x WHERE x.session_id = s.id) AS transcript_segment_count,
      (SELECT count(*)::int FROM media_files x WHERE x.session_id = s.id) AS media_count
    FROM sessions s
    WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw new ToolError("Session not found");
  return {
    id: str(row["id"]),
    title: str(row["title"]),
    brief: str(row["brief"]),
    status: str(row["status"], "recording"),
    surface: nullableStr(row["surface"]),
    language: str(row["language"], "en"),
    duration_ms: toNumber(row["duration_ms"]),
    summary: nullableStr(row["summary"]),
    ai_checks: toNumber(row["ai_checks"]),
    ai_input_tokens: toNumber(row["ai_input_tokens"]),
    ai_output_tokens: toNumber(row["ai_output_tokens"]),
    ai_speech_ms: toNumber(row["ai_speech_ms"]),
    ai_cost_usd: toNumber(row["ai_cost_usd"]),
    created_at: str(row["created_at"]),
    updated_at: str(row["updated_at"]),
    counts: {
      issues: toNumber(row["issue_count"]),
      open_issues: toNumber(row["open_issue_count"]),
      sightings: toNumber(row["sighting_count"]),
      questions: toNumber(row["question_count"]),
      markers: toNumber(row["marker_count"]),
      transcript_segments: toNumber(row["transcript_segment_count"]),
      media: toNumber(row["media_count"]),
    },
  };
}

/* ---------- issues & sightings ---------- */

export interface GetIssuesInput {
  session_id?: string | undefined;
  status?: string | undefined;
  type?: string | undefined;
  severity?: string | undefined;
  query?: string | undefined;
  limit: number;
  offset: number;
}

function mapSighting(row: Raw) {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    issue_id: str(row["issue_id"]),
    source: str(row["source"], "user"),
    at_ms: toNumber(row["at_ms"]),
    quote: str(row["quote"]),
    note: str(row["note"]),
    region: json(row["region"]),
    screenshot_path: nullableStr(row["screenshot_path"]),
    created_at: str(row["created_at"]),
  };
}

export async function getIssuesForMcp(userId: string, input: GetIssuesInput) {
  if (input.session_id) await requireOwnedSession(userId, input.session_id);
  const sql = await getSql();
  const sessionId = input.session_id ?? null;
  const status = input.status ?? null;
  const type = input.type ?? null;
  const severity = input.severity ?? null;
  const query = input.query?.trim() ?? "";
  const filters = sql`
    WHERE s.user_id = ${userId}
    ${sessionId ? sql`AND i.session_id = ${sessionId}::uuid` : sql``}
    ${status ? sql`AND i.status = ${status}` : sql``}
    ${type ? sql`AND i.type = ${type}` : sql``}
    ${severity ? sql`AND i.severity = ${severity}` : sql``}
    ${
      query
        ? sql`AND (
            i.title ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.description ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.steps ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.expected ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.actual ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.notes ILIKE ${likePattern(query)} ESCAPE '!'
            OR i.quote ILIKE ${likePattern(query)} ESCAPE '!'
          )`
        : sql``
    }
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT i.id, i.session_id, s.title AS session_title, i.title, i.description,
        i.steps, i.expected, i.actual, i.notes, i.type, i.severity, i.source,
        i.status, i.merged_into, i.confidence, i.at_ms, i.region, i.screenshot_path,
        i.quote, i.created_at, i.updated_at
      FROM issues i JOIN sessions s ON s.id = i.session_id
      ${filters}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total
      FROM issues i JOIN sessions s ON s.id = i.session_id
      ${filters}
    `,
  ]);
  const ids = rows.map((row) => str(row["id"]));
  const sightings = ids.length
    ? await sql<Raw[]>`
        SELECT si.id, si.session_id, si.issue_id, si.source, si.at_ms, si.quote,
          si.note, si.region, si.screenshot_path, si.created_at
        FROM issue_sightings si JOIN sessions s ON s.id = si.session_id
        WHERE s.user_id = ${userId} AND si.issue_id IN ${sql(ids)}
        ORDER BY si.at_ms ASC, si.id ASC
      `
    : [];
  const sightingsByIssue = new Map<string, ReturnType<typeof mapSighting>[]>();
  for (const row of sightings) {
    const sighting = mapSighting(row);
    const list = sightingsByIssue.get(sighting.issue_id) ?? [];
    list.push(sighting);
    sightingsByIssue.set(sighting.issue_id, list);
  }
  return {
    total: toNumber(counted[0]?.total),
    issues: rows.map((row) => {
      const id = str(row["id"]);
      return {
        id,
        session_id: str(row["session_id"]),
        session_title: str(row["session_title"]),
        title: str(row["title"]),
        description: str(row["description"]),
        steps: str(row["steps"]),
        expected: str(row["expected"]),
        actual: str(row["actual"]),
        notes: str(row["notes"]),
        type: str(row["type"], "other"),
        severity: str(row["severity"], "medium"),
        source: str(row["source"], "user"),
        status: str(row["status"], "open"),
        merged_into: nullableStr(row["merged_into"]),
        confidence: toNumberOrNull(row["confidence"]),
        at_ms: toNumber(row["at_ms"]),
        region: json(row["region"]),
        screenshot_path: nullableStr(row["screenshot_path"]),
        quote: str(row["quote"]),
        created_at: str(row["created_at"]),
        updated_at: str(row["updated_at"]),
        sightings: sightingsByIssue.get(id) ?? [],
      };
    }),
  };
}

export interface GetSightingsInput {
  session_id?: string | undefined;
  issue_id?: string | undefined;
  source?: "user" | "speech" | "picture" | undefined;
  limit: number;
  offset: number;
}

export async function getSightingsForMcp(userId: string, input: GetSightingsInput) {
  if (input.session_id) await requireOwnedSession(userId, input.session_id);
  if (input.issue_id) await requireOwnedIssue(userId, input.issue_id);
  const sql = await getSql();
  const sessionId = input.session_id ?? null;
  const issueId = input.issue_id ?? null;
  const source = input.source ?? null;
  const filters = sql`
    WHERE s.user_id = ${userId}
    ${sessionId ? sql`AND si.session_id = ${sessionId}::uuid` : sql``}
    ${issueId ? sql`AND si.issue_id = ${issueId}::uuid` : sql``}
    ${source ? sql`AND si.source = ${source}` : sql``}
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT si.id, si.session_id, si.issue_id, si.source, si.at_ms, si.quote,
        si.note, si.region, si.screenshot_path, si.created_at
      FROM issue_sightings si JOIN sessions s ON s.id = si.session_id
      ${filters}
      ORDER BY si.at_ms ASC, si.id ASC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total
      FROM issue_sightings si JOIN sessions s ON s.id = si.session_id
      ${filters}
    `,
  ]);
  return { total: toNumber(counted[0]?.total), sightings: rows.map(mapSighting) };
}

/* ---------- questions / markers / transcript ---------- */

export interface GetQuestionsInput {
  session_id: string;
  status?: "open" | "skipped" | "yes" | "no" | undefined;
  limit: number;
  offset: number;
}

export async function getQuestionsForMcp(userId: string, input: GetQuestionsInput) {
  await requireOwnedSession(userId, input.session_id);
  const sql = await getSql();
  const status = input.status ?? null;
  const filters = sql`
    WHERE s.user_id = ${userId} AND q.session_id = ${input.session_id}::uuid
    ${status ? sql`AND q.status = ${status}` : sql``}
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT q.id, q.session_id, q.question, q.candidate, q.at_ms, q.region,
        q.screenshot_path, q.status, q.answer, q.issue_id, q.created_at
      FROM questions q JOIN sessions s ON s.id = q.session_id
      ${filters}
      ORDER BY q.at_ms ASC, q.id ASC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total
      FROM questions q JOIN sessions s ON s.id = q.session_id
      ${filters}
    `,
  ]);
  return {
    total: toNumber(counted[0]?.total),
    questions: rows.map((row) => ({
      id: str(row["id"]),
      session_id: str(row["session_id"]),
      question: str(row["question"]),
      candidate: json(row["candidate"]),
      at_ms: toNumber(row["at_ms"]),
      region: json(row["region"]),
      screenshot_path: nullableStr(row["screenshot_path"]),
      status: str(row["status"], "open"),
      answer: str(row["answer"]),
      issue_id: nullableStr(row["issue_id"]),
      created_at: str(row["created_at"]),
    })),
  };
}

export async function getMarkersForMcp(
  userId: string,
  input: { session_id: string; limit: number; offset: number },
) {
  await requireOwnedSession(userId, input.session_id);
  const sql = await getSql();
  const filters = sql`
    WHERE s.user_id = ${userId} AND m.session_id = ${input.session_id}::uuid
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT m.id, m.session_id, m.at_ms, m.note, m.created_at
      FROM markers m JOIN sessions s ON s.id = m.session_id
      ${filters}
      ORDER BY m.at_ms ASC, m.id ASC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total
      FROM markers m JOIN sessions s ON s.id = m.session_id
      ${filters}
    `,
  ]);
  return {
    total: toNumber(counted[0]?.total),
    markers: rows.map((row) => ({
      id: str(row["id"]),
      session_id: str(row["session_id"]),
      at_ms: toNumber(row["at_ms"]),
      note: str(row["note"]),
      created_at: str(row["created_at"]),
    })),
  };
}

export interface GetTranscriptInput {
  session_id: string;
  query?: string | undefined;
  start_ms?: number | undefined;
  end_ms?: number | undefined;
  limit: number;
  offset: number;
}

export async function getTranscriptForMcp(userId: string, input: GetTranscriptInput) {
  await requireOwnedSession(userId, input.session_id);
  const sql = await getSql();
  const query = input.query?.trim() ?? "";
  const startMs = input.start_ms ?? null;
  const endMs = input.end_ms ?? null;
  const filters = sql`
    WHERE s.user_id = ${userId} AND t.session_id = ${input.session_id}::uuid
    ${startMs !== null ? sql`AND t.end_ms >= ${startMs}` : sql``}
    ${endMs !== null ? sql`AND t.start_ms <= ${endMs}` : sql``}
    ${query ? sql`AND t.text ILIKE ${likePattern(query)} ESCAPE '!'` : sql``}
  `;
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT t.id, t.session_id, t.start_ms, t.end_ms, t.text, t.created_at
      FROM transcript_segments t JOIN sessions s ON s.id = t.session_id
      ${filters}
      ORDER BY t.start_ms ASC, t.id ASC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `,
    sql<{ total: number }[]>`
      SELECT count(*)::int AS total
      FROM transcript_segments t JOIN sessions s ON s.id = t.session_id
      ${filters}
    `,
  ]);
  const total = toNumber(counted[0]?.total);
  const segments = rows.map((row) => ({
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    start_ms: toNumber(row["start_ms"]),
    end_ms: toNumber(row["end_ms"]),
    text: str(row["text"]),
    created_at: str(row["created_at"]),
  }));
  return { total, segments, truncated: input.offset + segments.length < total };
}

/* ---------- media & screenshots ---------- */

export async function getMediaForMcp(userId: string, sessionId: string, baseUrl: string) {
  const normalizedSessionId = sessionId.toLowerCase();
  await requireOwnedSession(userId, normalizedSessionId);
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT m.id, m.track, m.kind, m.label, m.path, m.mime_type, m.size_bytes,
      m.duration_ms, m.created_at
    FROM media_files m JOIN sessions s ON s.id = m.session_id
    WHERE s.user_id = ${userId} AND m.session_id = ${normalizedSessionId}::uuid
    ORDER BY m.created_at ASC, m.id ASC
  `;
  return {
    media: rows.map((row) => {
      const rawPath = str(row["path"]);
      const parsed = parseRecordingPath(rawPath);
      const path =
        parsed && parsed.folder === "media" && parsed.sessionId === normalizedSessionId
          ? rawPath
          : null;
      return {
        id: str(row["id"]),
        track: str(row["track"]),
        kind: str(row["kind"], "video"),
        label: str(row["label"]),
        path,
        url: path ? buildSignedFileUrl(baseUrl, path) : null,
        mime_type: str(row["mime_type"]),
        size_bytes: toNumber(row["size_bytes"]),
        duration_ms: toNumber(row["duration_ms"]),
        created_at: str(row["created_at"]),
      };
    }),
  };
}

export type ScreenshotResult =
  | { kind: "image"; mimeType: string; data: string; description: string }
  | { kind: "too-large"; url: string; size: number; mimeType: string }
  | { kind: "unsupported"; url: string; mimeType: string }
  | { kind: "not-found" };

export async function getScreenshotForMcp(
  userId: string,
  rawPath: string,
  baseUrl: string,
): Promise<ScreenshotResult> {
  // Normalize only the session UUID segment; folder and filename stay case-sensitive/strict.
  const segments = rawPath.split("/");
  if (segments.length !== 3) return { kind: "not-found" };
  const [rawSessionId = "", folder = "", fileName = ""] = segments;
  if (!rawSessionId || !folder || !fileName) return { kind: "not-found" };
  const path = `${rawSessionId.toLowerCase()}/${folder}/${fileName}`;
  const parsed = parseRecordingPath(path);
  if (!parsed || parsed.folder !== "shots") return { kind: "not-found" };
  if (!(await sessionBelongsTo(userId, parsed.sessionId))) return { kind: "not-found" };
  const target = resolveRecordingPath(path);
  if (!target) return { kind: "not-found" };
  const url = buildSignedFileUrl(baseUrl, `${parsed.sessionId}/${parsed.folder}/${parsed.name}`);
  const mimeType = contentTypeFor(parsed.name);
  let size: number;
  try {
    await ensureNoSymlink(target.file);
    const info = await lstat(target.file);
    if (!info.isFile()) return { kind: "not-found" };
    size = info.size;
  } catch {
    return { kind: "not-found" };
  }
  if (size > MAX_INLINE_SCREENSHOT_BYTES) {
    return { kind: "too-large", url, size, mimeType };
  }
  if (!mimeType.startsWith("image/")) {
    return { kind: "unsupported", url, mimeType };
  }
  try {
    const bytes = await readFile(target.file);
    if (bytes.byteLength > MAX_INLINE_SCREENSHOT_BYTES) {
      return { kind: "too-large", url, size: bytes.byteLength, mimeType };
    }
    return {
      kind: "image",
      mimeType,
      data: bytes.toString("base64"),
      description: `Screenshot ${parsed.name} for session ${parsed.sessionId} (${mimeType}, ${bytes.byteLength} bytes).`,
    };
  } catch {
    return { kind: "not-found" };
  }
}
