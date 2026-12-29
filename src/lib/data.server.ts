import type postgres from "postgres";
import type { ISql } from "postgres";
import { getSql, toNumber, toNumberOrNull, toText, jsonValue } from "./db.server";
import {
  defaultLinearSettings,
  normalizeLinearSettings,
  type LinearSettings,
  type LinearTeamDefaults,
} from "./linear-fields";
import {
  SEVERITIES,
  type FullIssue,
  type Issue,
  type IssueExport,
  type Json,
  type Marker,
  type MediaFile,
  type Question,
  type Segment,
  type Session,
  type SessionBundle,
  type SessionSummary,
  type Sighting,
  type TrackerSummary,
} from "./domain";

type Raw = Record<string, unknown>;
export type DbExecutor = ISql;

async function dbOr(exec?: DbExecutor) {
  return exec ?? (await getSql());
}

async function within<T>(
  exec: DbExecutor | undefined,
  work: (db: DbExecutor) => Promise<T>,
): Promise<T> {
  if (exec) return work(exec);
  const sql = await getSql();
  return (await sql.begin(async (tx) => work(tx))) as T;
}

function notFound(message = "Session not found"): Error {
  return Object.assign(new Error(message), { statusCode: 404 });
}

const str = (value: unknown, fallback = ""): string =>
  value === null || value === undefined ? fallback : toText(value);
const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : toText(value);
const json = (value: unknown): Json | null =>
  value === null || value === undefined ? null : (jsonValue(value) as Json);

function mapSession(row: Raw): Session {
  return {
    id: str(row["id"]),
    user_id: str(row["user_id"]),
    title: str(row["title"]),
    brief: str(row["brief"]),
    language: str(row["language"], "en"),
    status: str(row["status"], "recording") as Session["status"],
    surface: nullableStr(row["surface"]),
    duration_ms: toNumber(row["duration_ms"]),
    summary: nullableStr(row["summary"]),
    ai_checks: toNumber(row["ai_checks"]),
    ai_input_tokens: toNumber(row["ai_input_tokens"]),
    ai_output_tokens: toNumber(row["ai_output_tokens"]),
    ai_speech_ms: toNumber(row["ai_speech_ms"]),
    ai_cost_usd: toNumber(row["ai_cost_usd"]),
    logs_ai_enabled: row["logs_ai_enabled"] === true,
    created_at: str(row["created_at"]),
    updated_at: str(row["updated_at"]),
  };
}

function mapIssue(row: Raw): Issue {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    title: str(row["title"]),
    description: str(row["description"]),
    steps: str(row["steps"]),
    expected: str(row["expected"]),
    actual: str(row["actual"]),
    notes: str(row["notes"]),
    type: str(row["type"], "other"),
    severity: str(row["severity"], "medium"),
    source: str(row["source"], "user") as Issue["source"],
    status: str(row["status"], "open") as Issue["status"],
    merged_into: nullableStr(row["merged_into"]),
    confidence: toNumberOrNull(row["confidence"]),
    at_ms: toNumber(row["at_ms"]),
    region: json(row["region"]),
    screenshot_path: nullableStr(row["screenshot_path"]),
    quote: str(row["quote"]),
    created_at: str(row["created_at"]),
    updated_at: str(row["updated_at"]),
  };
}

function mapSighting(row: Raw): Sighting {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    issue_id: str(row["issue_id"]),
    source: str(row["source"], "user") as Sighting["source"],
    at_ms: toNumber(row["at_ms"]),
    quote: str(row["quote"]),
    note: str(row["note"]),
    region: json(row["region"]),
    screenshot_path: nullableStr(row["screenshot_path"]),
    created_at: str(row["created_at"]),
  };
}

function mapQuestion(row: Raw): Question {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    question: str(row["question"]),
    candidate: (json(row["candidate"]) ?? {}) as Json,
    at_ms: toNumber(row["at_ms"]),
    region: json(row["region"]),
    screenshot_path: nullableStr(row["screenshot_path"]),
    status: str(row["status"], "open") as Question["status"],
    answer: str(row["answer"]),
    issue_id: nullableStr(row["issue_id"]),
    answered_by: str(row["answered_by"], "user") as Question["answered_by"],
    issue_created: Boolean(row["issue_created"]),
    created_at: str(row["created_at"]),
  };
}

function mapMarker(row: Raw): Marker {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    at_ms: toNumber(row["at_ms"]),
    note: str(row["note"]),
    created_at: str(row["created_at"]),
  };
}

function mapSegment(row: Raw): Segment {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    start_ms: toNumber(row["start_ms"]),
    end_ms: toNumber(row["end_ms"]),
    text: str(row["text"]),
    created_at: str(row["created_at"]),
  };
}

function mapMedia(row: Raw): MediaFile {
  return {
    id: str(row["id"]),
    session_id: str(row["session_id"]),
    track: str(row["track"]),
    kind: str(row["kind"], "video") as MediaFile["kind"],
    label: str(row["label"]),
    path: str(row["path"]),
    mime_type: str(row["mime_type"]),
    size_bytes: toNumber(row["size_bytes"]),
    duration_ms: toNumber(row["duration_ms"]),
    created_at: str(row["created_at"]),
  };
}

function mapExport(row: Raw): IssueExport {
  return {
    id: str(row["id"]),
    issue_id: str(row["issue_id"]),
    target: str(row["target"], "github") as IssueExport["target"],
    destination: str(row["destination"]),
    destination_label: str(row["destination_label"]),
    status: str(row["status"], "sending") as IssueExport["status"],
    external_ref: nullableStr(row["external_ref"]),
    url: nullableStr(row["url"]),
    error: nullableStr(row["error"]),
    attempted_at: str(row["attempted_at"]),
    created_at: str(row["created_at"]),
  };
}

/* ---------- sessions ---------- */

export async function sessionBelongsTo(userId: string, sessionId: string): Promise<boolean> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT 1 FROM sessions WHERE id = ${sessionId}::uuid AND user_id = ${userId} LIMIT 1
  `;
  return rows.length > 0;
}

export async function assertSessionOwned(userId: string, sessionId: string): Promise<void> {
  if (!(await sessionBelongsTo(userId, sessionId))) {
    throw Object.assign(new Error("Session not found"), { statusCode: 404 });
  }
}

export async function listSessions(
  userId: string,
  page: number,
  perPage: number,
): Promise<{ sessions: SessionSummary[]; total: number }> {
  const sql = await getSql();
  const offset = Math.max(0, (page - 1) * perPage);
  const [rows, counted] = await Promise.all([
    sql<Raw[]>`
      SELECT s.id, s.title, s.status, s.duration_ms, s.created_at,
        (SELECT count(*)::int FROM issues i WHERE i.session_id = s.id AND i.status = 'open') AS open_issues
      FROM sessions s
      WHERE s.user_id = ${userId}
      ORDER BY s.created_at DESC, s.id
      LIMIT ${perPage} OFFSET ${offset}
    `,
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM sessions WHERE user_id = ${userId}`,
  ]);
  return {
    sessions: rows.map((row) => ({
      id: str(row["id"]),
      title: str(row["title"]),
      status: str(row["status"], "recording") as SessionSummary["status"],
      duration_ms: toNumber(row["duration_ms"]),
      created_at: str(row["created_at"]),
      open_issues: toNumber(row["open_issues"]),
    })),
    total: toNumber(counted[0]?.total),
  };
}

export async function getSession(userId: string, sessionId: string): Promise<Session | null> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT * FROM sessions WHERE id = ${sessionId}::uuid AND user_id = ${userId} LIMIT 1
  `;
  return rows[0] ? mapSession(rows[0]) : null;
}

export async function getSessionBundle(
  userId: string,
  sessionId: string,
): Promise<SessionBundle | null> {
  const sql = await getSql();
  const session = await getSession(userId, sessionId);
  if (!session) return null;
  const [issues, sightings, questions, markers, transcript, media, exports] = await Promise.all([
    sql<Raw[]>`
      SELECT * FROM issues WHERE session_id = ${sessionId}::uuid ORDER BY at_ms, id
    `,
    sql<Raw[]>`
      SELECT * FROM issue_sightings WHERE session_id = ${sessionId}::uuid ORDER BY at_ms, id
    `,
    sql<Raw[]>`
      SELECT * FROM questions WHERE session_id = ${sessionId}::uuid ORDER BY at_ms, id
    `,
    sql<Raw[]>`
      SELECT * FROM markers WHERE session_id = ${sessionId}::uuid ORDER BY at_ms, id
    `,
    sql<Raw[]>`
      SELECT * FROM transcript_segments WHERE session_id = ${sessionId}::uuid ORDER BY start_ms, id
    `,
    sql<Raw[]>`
      SELECT * FROM media_files WHERE session_id = ${sessionId}::uuid ORDER BY created_at, id
    `,
    sql<Raw[]>`
      SELECT e.* FROM issue_exports e
      JOIN issues i ON i.id = e.issue_id
      JOIN sessions s ON s.id = i.session_id
      WHERE i.session_id = ${sessionId}::uuid AND s.user_id = ${userId}
      LIMIT 1000
    `,
  ]);
  const mappedSightings = sightings.map(mapSighting);
  return {
    session,
    issues: issues.map((row) => {
      const issue = mapIssue(row);
      return { ...issue, sightings: mappedSightings.filter((s) => s.issue_id === issue.id) };
    }),
    questions: questions.map(mapQuestion),
    markers: markers.map(mapMarker),
    transcript: transcript.map(mapSegment),
    media: media.map(mapMedia),
    exports: exports.map(mapExport),
  };
}

export async function createSessionRecord(
  userId: string,
  input: {
    id?: string | null;
    title: string;
    brief: string;
    language: string;
    surface: string | null;
  },
): Promise<string> {
  const sql = await getSql();
  if (input.id) {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO sessions (id, user_id, title, brief, language, surface)
      VALUES (${input.id}::uuid, ${userId}, ${input.title}, ${input.brief}, ${input.language}, ${input.surface})
      ON CONFLICT (id) DO NOTHING
      RETURNING id
    `;
    if (rows[0]?.id) return rows[0].id;
    const existing = await sql<{ id: string }[]>`
      SELECT id FROM sessions WHERE id = ${input.id}::uuid AND user_id = ${userId} LIMIT 1
    `;
    if (existing[0]?.id) return existing[0].id;
    throw notFound();
  }
  const rows = await sql<{ id: string }[]>`
    INSERT INTO sessions (user_id, title, brief, language, surface)
    VALUES (${userId}, ${input.title}, ${input.brief}, ${input.language}, ${input.surface})
    RETURNING id
  `;
  const id = rows[0]?.id;
  if (!id) throw new Error("Could not create the session");
  return id;
}

export async function setSessionStatus(
  userId: string,
  sessionId: string,
  status: Session["status"],
  durationMs?: number,
): Promise<void> {
  const sql = await getSql();
  await sql`
    UPDATE sessions
    SET status = ${status},
        duration_ms = COALESCE(${durationMs ?? null}::integer, duration_ms)
    WHERE id = ${sessionId}::uuid AND user_id = ${userId}
  `;
}

export async function markSessionReady(
  userId: string,
  sessionId: string,
  durationMs: number,
): Promise<void> {
  const sql = await getSql();
  await sql`
    UPDATE sessions SET status = 'ready', duration_ms = ${durationMs}
    WHERE id = ${sessionId}::uuid AND user_id = ${userId}
  `;
}

/** Opt-in flag for sending bounded redacted log excerpts to DeepSeek (default false). */
export async function setLogsAiEnabledRecord(
  userId: string,
  sessionId: string,
  enabled: boolean,
): Promise<boolean> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<{ logs_ai_enabled: boolean }[]>`
    UPDATE sessions SET logs_ai_enabled = ${enabled}
    WHERE id = ${sessionId}::uuid AND user_id = ${userId}
    RETURNING logs_ai_enabled
  `;
  if (!rows[0]) throw Object.assign(new Error("Session not found"), { statusCode: 404 });
  return rows[0].logs_ai_enabled === true;
}

export async function deleteSessionRecord(userId: string, sessionId: string): Promise<void> {
  const sql = await getSql();
  await sql`DELETE FROM sessions WHERE id = ${sessionId}::uuid AND user_id = ${userId}`;
}

export async function addMarkerRecord(
  userId: string,
  sessionId: string,
  atMs: number,
  clientKey?: string | null,
): Promise<string> {
  const sql = await getSql();
  if (clientKey) {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO markers (session_id, at_ms, client_key)
      SELECT s.id, ${atMs}, ${clientKey}::uuid
      FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
      ON CONFLICT (session_id, client_key) WHERE client_key IS NOT NULL DO NOTHING
      RETURNING id
    `;
    if (rows[0]?.id) return rows[0].id;
    const existing = await sql<{ id: string }[]>`
      SELECT m.id FROM markers m JOIN sessions s ON s.id = m.session_id
      WHERE m.session_id = ${sessionId}::uuid AND m.client_key = ${clientKey}::uuid
        AND s.user_id = ${userId}
      LIMIT 1
    `;
    if (existing[0]?.id) return existing[0].id;
    throw notFound();
  }
  const rows = await sql<{ id: string }[]>`
    INSERT INTO markers (session_id, at_ms)
    SELECT s.id, ${atMs} FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    RETURNING id
  `;
  const id = rows[0]?.id;
  if (!id) throw notFound();
  return id;
}

export async function getLiveState(
  userId: string,
  sessionId: string,
): Promise<{ issues: Issue[]; questions: Question[] }> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const [issues, questions] = await Promise.all([
    sql<Raw[]>`
      SELECT * FROM issues
      WHERE session_id = ${sessionId}::uuid AND status = 'open'
      ORDER BY created_at DESC LIMIT 100
    `,
    sql<Raw[]>`
      SELECT * FROM questions
      WHERE session_id = ${sessionId}::uuid AND status = 'open'
      ORDER BY created_at LIMIT 50
    `,
  ]);
  return { issues: issues.map(mapIssue), questions: questions.map(mapQuestion) };
}

export async function getSessionMedia(
  userId: string,
  sessionId: string,
): Promise<{ track: string; duration_ms: number }[]> {
  await assertSessionOwned(userId, sessionId);
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT track, duration_ms FROM media_files WHERE session_id = ${sessionId}::uuid
  `;
  return rows.map((row) => ({
    track: str(row["track"]),
    duration_ms: toNumber(row["duration_ms"]),
  }));
}

export interface MediaInput {
  track: string;
  kind: MediaFile["kind"];
  label: string;
  path: string;
  mimeType: string;
  sizeBytes: number;
  durationMs: number;
}

export async function upsertMediaRecord(
  userId: string,
  sessionId: string,
  input: MediaInput,
): Promise<void> {
  const sql = await getSql();
  const rows = await sql<{ id: string }[]>`
    INSERT INTO media_files (session_id, track, kind, label, path, mime_type, size_bytes, duration_ms)
    SELECT s.id, ${input.track}, ${input.kind}, ${input.label}, ${input.path},
           ${input.mimeType}, ${input.sizeBytes}, ${input.durationMs}
    FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    ON CONFLICT (session_id, track) DO UPDATE SET
      kind = EXCLUDED.kind,
      label = EXCLUDED.label,
      path = EXCLUDED.path,
      mime_type = EXCLUDED.mime_type,
      size_bytes = EXCLUDED.size_bytes,
      duration_ms = EXCLUDED.duration_ms
    RETURNING id
  `;
  if (!rows[0]) throw new Error("Session not found");
}

/* ---------- issues & sightings ---------- */

export interface IssueInput {
  sessionId: string;
  title: string;
  description?: string;
  steps?: string;
  expected?: string;
  actual?: string;
  notes?: string;
  type?: string;
  severity?: string;
  source?: Issue["source"];
  status?: Issue["status"];
  confidence?: number | null;
  atMs?: number;
  quote?: string;
  region?: Json | null;
  screenshotPath?: string | null;
  clientKey?: string | null;
}

export async function createIssueRecord(
  userId: string,
  input: IssueInput,
  exec?: DbExecutor,
): Promise<Issue> {
  const sql = await dbOr(exec);
  if (input.clientKey) {
    const rows = await sql<Raw[]>`
      INSERT INTO issues (
        session_id, title, description, steps, expected, actual, notes, type, severity,
        source, status, confidence, at_ms, quote, region, screenshot_path, client_key
      )
      SELECT s.id, ${input.title}, ${input.description ?? ""}, ${input.steps ?? ""},
        ${input.expected ?? ""}, ${input.actual ?? ""}, ${input.notes ?? ""},
        ${input.type ?? "other"}, ${input.severity ?? "medium"}, ${input.source ?? "user"},
        ${input.status ?? "open"}, ${input.confidence ?? null}, ${input.atMs ?? 0},
        ${input.quote ?? ""}, ${input.region != null ? sql.json(input.region) : null},
        ${input.screenshotPath ?? null}, ${input.clientKey}::uuid
      FROM sessions s WHERE s.id = ${input.sessionId}::uuid AND s.user_id = ${userId}
      ON CONFLICT (session_id, client_key) WHERE client_key IS NOT NULL DO NOTHING
      RETURNING *
    `;
    if (rows[0]) return mapIssue(rows[0]);
    const existing = await sql<Raw[]>`
      SELECT i.* FROM issues i JOIN sessions s ON s.id = i.session_id
      WHERE i.session_id = ${input.sessionId}::uuid AND i.client_key = ${input.clientKey}::uuid
        AND s.user_id = ${userId}
      LIMIT 1
    `;
    if (existing[0]) return mapIssue(existing[0]);
    throw notFound();
  }
  const rows = await sql<Raw[]>`
    INSERT INTO issues (
      session_id, title, description, steps, expected, actual, notes, type, severity,
      source, status, confidence, at_ms, quote, region, screenshot_path
    )
    SELECT s.id, ${input.title}, ${input.description ?? ""}, ${input.steps ?? ""},
      ${input.expected ?? ""}, ${input.actual ?? ""}, ${input.notes ?? ""},
      ${input.type ?? "other"}, ${input.severity ?? "medium"}, ${input.source ?? "user"},
      ${input.status ?? "open"}, ${input.confidence ?? null}, ${input.atMs ?? 0},
      ${input.quote ?? ""}, ${input.region != null ? sql.json(input.region) : null},
      ${input.screenshotPath ?? null}
    FROM sessions s WHERE s.id = ${input.sessionId}::uuid AND s.user_id = ${userId}
    RETURNING *
  `;
  if (!rows[0]) throw notFound();
  return mapIssue(rows[0]);
}

export interface IssueFieldsInput {
  title?: string | undefined;
  description?: string | undefined;
  steps?: string | undefined;
  expected?: string | undefined;
  actual?: string | undefined;
  notes?: string | undefined;
  type?: string | undefined;
  severity?: string | undefined;
  status?: Issue["status"] | undefined;
}

export async function updateIssueRecord(
  userId: string,
  issueId: string,
  fields: IssueFieldsInput,
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  const rows = await sql<{ id: string }[]>`
    UPDATE issues i SET
      title = COALESCE(${fields.title ?? null}, i.title),
      description = COALESCE(${fields.description ?? null}, i.description),
      steps = COALESCE(${fields.steps ?? null}, i.steps),
      expected = COALESCE(${fields.expected ?? null}, i.expected),
      actual = COALESCE(${fields.actual ?? null}, i.actual),
      notes = COALESCE(${fields.notes ?? null}, i.notes),
      type = COALESCE(${fields.type ?? null}, i.type),
      severity = COALESCE(${fields.severity ?? null}, i.severity),
      status = COALESCE(${fields.status ?? null}, i.status)
    WHERE i.id = ${issueId}::uuid
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = i.session_id AND s.user_id = ${userId}
      )
    RETURNING i.id
  `;
  if (!rows[0]) throw new Error("Issue not found");
}

export async function setIssuesStatus(
  userId: string,
  issueIds: string[],
  status: Issue["status"],
): Promise<void> {
  const unique = [...new Set(issueIds)];
  if (unique.length === 0) return;
  const sql = await getSql();
  await sql.begin(async (tx) => {
    const owned = await tx<{ id: string }[]>`
      SELECT i.id FROM issues i JOIN sessions s ON s.id = i.session_id
      WHERE i.id IN ${tx(unique)} AND s.user_id = ${userId}
    `;
    if (owned.length !== unique.length) throw new Error("Issue not found");
    await tx`
      UPDATE issues SET status = ${status} WHERE id IN ${tx(unique)}
    `;
  });
}

export function highestSeverity(severities: string[]): string {
  return SEVERITIES.find((severity) => severities.includes(severity)) ?? "medium";
}

export interface SightingInput {
  sessionId: string;
  issueId: string;
  source: Sighting["source"];
  atMs: number;
  quote?: string;
  note?: string;
  region?: Json | null;
  screenshotPath?: string | null;
  questionId?: string | null;
}

async function insertSightings(
  sql: DbExecutor,
  userId: string,
  sightings: SightingInput[],
): Promise<void> {
  for (const sighting of sightings) {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO issue_sightings (
        session_id, issue_id, source, at_ms, quote, note, region, screenshot_path, question_id
      )
      SELECT i.session_id, i.id, ${sighting.source}, ${sighting.atMs}, ${sighting.quote ?? ""},
        ${sighting.note ?? ""}, ${sighting.region != null ? sql.json(sighting.region) : null},
        ${sighting.screenshotPath ?? null}, ${sighting.questionId ?? null}
      FROM issues i
      JOIN sessions s ON s.id = i.session_id
      WHERE i.id = ${sighting.issueId}::uuid
        AND i.session_id = ${sighting.sessionId}::uuid
        AND s.user_id = ${userId}
      RETURNING id
    `;
    if (!rows[0]) throw new Error("Issue not found");
  }
}

export async function addSightingRecords(
  userId: string,
  sightings: SightingInput[],
  exec?: DbExecutor,
): Promise<void> {
  if (sightings.length === 0) return;
  await within(exec, (db) => insertSightings(db, userId, sightings));
}

export async function mergeIssueRecords(
  userId: string,
  keepId: string,
  dropIds: string[],
  exec?: DbExecutor,
): Promise<void> {
  const ids = [...new Set(dropIds)].filter((id) => id !== keepId);
  if (ids.length === 0) return;
  await within(exec, async (sql) => {
    const owned = await sql<Raw[]>`
      SELECT i.* FROM issues i JOIN sessions s ON s.id = i.session_id
      WHERE i.id IN ${sql([keepId, ...ids])} AND s.user_id = ${userId}
    `;
    const keepRow = owned.find((row) => str(row["id"]) === keepId);
    if (!keepRow || owned.length !== ids.length + 1) throw new Error("Issue not found");
    const keep = mapIssue(keepRow);
    const dropped = owned.filter((row) => str(row["id"]) !== keepId).map(mapIssue);
    if (dropped.some((issue) => issue.session_id !== keep.session_id)) {
      throw new Error("Issues belong to different sessions");
    }
    for (const issue of dropped) {
      const creators = await sql<{ id: string }[]>`
        SELECT id FROM questions
        WHERE issue_id = ${issue.id}::uuid AND issue_created = true
        ORDER BY created_at LIMIT 1
      `;
      await sql`
        INSERT INTO issue_sightings (
          session_id, issue_id, source, at_ms, quote, note, region, screenshot_path, question_id
        )
        VALUES (${issue.session_id}::uuid, ${keep.id}::uuid, ${issue.source}, ${issue.at_ms},
          ${issue.quote}, ${[issue.title, issue.description].filter(Boolean).join("\n")},
          ${issue.region != null ? sql.json(issue.region) : null}, ${issue.screenshot_path},
          ${creators[0]?.id ?? null})
      `;
    }
    await sql`
      UPDATE issue_sightings SET issue_id = ${keep.id}::uuid WHERE issue_id IN ${sql(ids)}
    `;
    const notes = [keep, ...dropped]
      .map((issue) => issue.notes)
      .filter(Boolean)
      .join("\n\n");
    const severity = highestSeverity([keep, ...dropped].map((issue) => issue.severity));
    await sql`
      UPDATE issues SET severity = ${severity}, notes = ${notes}
      WHERE id = ${keep.id}::uuid
    `;
    await sql`
      UPDATE issues SET status = 'merged', merged_into = ${keep.id}::uuid
      WHERE id IN ${sql(ids)}
    `;
  });
}

export async function separateSightingRecord(userId: string, sightingId: string): Promise<string> {
  const sql = await getSql();
  return sql.begin(async (tx) => {
    const rows = await tx<Raw[]>`
      SELECT si.*, i.type AS issue_type, i.severity AS issue_severity, i.title AS issue_title
      FROM issue_sightings si
      JOIN issues i ON i.id = si.issue_id
      JOIN sessions s ON s.id = i.session_id
      WHERE si.id = ${sightingId}::uuid AND s.user_id = ${userId}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) throw new Error("Sighting not found");
    const sighting = mapSighting(row);
    const [firstLine = "", ...rest] = (sighting.note || sighting.quote).split("\n");
    const created = await tx<{ id: string }[]>`
      INSERT INTO issues (
        session_id, title, description, type, severity, source, at_ms, quote, region, screenshot_path
      ) VALUES (
        ${sighting.session_id}::uuid, ${firstLine.slice(0, 200) || str(row["issue_title"])},
        ${rest.join("\n").trim()}, ${str(row["issue_type"], "other")},
        ${str(row["issue_severity"], "medium")}, ${sighting.source}, ${sighting.at_ms},
        ${sighting.quote}, ${sighting.region != null ? tx.json(sighting.region) : null},
        ${sighting.screenshot_path}
      ) RETURNING id
    `;
    const createdId = created[0]?.id;
    if (!createdId) throw new Error("Could not create the issue");
    const removed = await tx<{ id: string }[]>`
      DELETE FROM issue_sightings WHERE id = ${sightingId}::uuid RETURNING id
    `;
    if (!removed[0]) throw new Error("Could not remove the sighting");
    return createdId;
  });
}

/* ---------- AI usage / transcript / questions ---------- */

export async function addUsageRecord(
  userId: string,
  sessionId: string,
  usage: { checks?: number; input?: number; output?: number; speechMs?: number; cost: number },
  exec?: DbExecutor,
): Promise<void> {
  try {
    const sql = await dbOr(exec);
    await sql`
      UPDATE sessions SET
        ai_checks = ai_checks + ${usage.checks ?? 0}::integer,
        ai_input_tokens = ai_input_tokens + ${usage.input ?? 0}::bigint,
        ai_output_tokens = ai_output_tokens + ${usage.output ?? 0}::bigint,
        ai_speech_ms = ai_speech_ms + ${Math.round(usage.speechMs ?? 0)}::bigint,
        ai_cost_usd = ai_cost_usd + ${usage.cost}::numeric
      WHERE id = ${sessionId}::uuid AND user_id = ${userId}
    `;
  } catch (error) {
    console.error(
      "Could not record AI usage",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function insertTranscriptSegment(
  userId: string,
  sessionId: string,
  input: { startMs: number; endMs: number; text: string; clientKey?: string | null },
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  if (input.clientKey) {
    const rows = await sql<{ id: string }[]>`
      INSERT INTO transcript_segments (session_id, start_ms, end_ms, text, client_key)
      SELECT s.id, ${input.startMs}, ${input.endMs}, ${input.text}, ${input.clientKey}::uuid
      FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
      ON CONFLICT (session_id, client_key) WHERE client_key IS NOT NULL DO NOTHING
      RETURNING id
    `;
    if (rows[0]) return;
    const existing = await sql<{ id: string }[]>`
      SELECT t.id FROM transcript_segments t JOIN sessions s ON s.id = t.session_id
      WHERE t.session_id = ${sessionId}::uuid AND t.client_key = ${input.clientKey}::uuid
        AND s.user_id = ${userId}
      LIMIT 1
    `;
    if (existing[0]) return;
    throw notFound();
  }
  const rows = await sql<{ id: string }[]>`
    INSERT INTO transcript_segments (session_id, start_ms, end_ms, text)
    SELECT s.id, ${input.startMs}, ${input.endMs}, ${input.text}
    FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    RETURNING id
  `;
  if (!rows[0]) throw notFound();
}

export async function getQuestionForUser(
  userId: string,
  questionId: string,
  exec?: DbExecutor,
): Promise<{ question: string; session_id: string } | null> {
  const sql = await dbOr(exec);
  const rows = await sql<Raw[]>`
    SELECT q.question, q.session_id FROM questions q
    JOIN sessions s ON s.id = q.session_id
    WHERE q.id = ${questionId}::uuid AND s.user_id = ${userId}
    LIMIT 1
  `;
  const row = rows[0];
  return row ? { question: str(row["question"]), session_id: str(row["session_id"]) } : null;
}

export async function getQuestionRecordForUser(
  userId: string,
  questionId: string,
  exec?: DbExecutor,
): Promise<Question | null> {
  const sql = await dbOr(exec);
  const rows = await sql<Raw[]>`
    SELECT q.* FROM questions q
    JOIN sessions s ON s.id = q.session_id
    WHERE q.id = ${questionId}::uuid AND s.user_id = ${userId}
    LIMIT 1
  `;
  return rows[0] ? mapQuestion(rows[0]) : null;
}

export type VoiceAnswerClaim =
  | { outcome: "answered" | "revised"; question: Question }
  | { outcome: "unchanged"; status: Question["status"] }
  | { outcome: "already-answered"; status: Question["status"] | null };

/** Removes the effects of a voice "yes" answer before the question is re-answered. */
async function reverseVoiceAnswerInTx(
  tx: postgres.TransactionSql,
  question: Question,
): Promise<void> {
  if (question.status !== "yes") return;
  // Merges move sightings to the kept issue; remove every sighting this question created.
  await tx`DELETE FROM issue_sightings WHERE question_id = ${question.id}::uuid`;
  if (!question.issue_id || !question.issue_created) return;
  const issueRows = await tx<Raw[]>`
    SELECT id, status, merged_into FROM issues
    WHERE id = ${question.issue_id}::uuid
    FOR UPDATE
  `;
  const issueRow = issueRows[0];
  if (!issueRow) return;
  const merged = nullableStr(issueRow["merged_into"]);
  if (str(issueRow["status"], "open") === "merged" || merged !== null) {
    // A merged-away tombstone: only delete it when nothing still points at or hangs from it.
    const exported = await tx<{ id: string }[]>`
      SELECT id FROM issue_exports WHERE issue_id = ${question.issue_id}::uuid LIMIT 1
    `;
    const linked = await tx<{ id: string }[]>`
      SELECT id FROM questions
      WHERE issue_id = ${question.issue_id}::uuid AND id <> ${question.id}::uuid
      LIMIT 1
    `;
    const children = await tx<{ id: string }[]>`
      SELECT id FROM issues WHERE merged_into = ${question.issue_id}::uuid LIMIT 1
    `;
    if (!exported[0] && !linked[0] && !children[0]) {
      await tx`DELETE FROM issues WHERE id = ${question.issue_id}::uuid`;
    }
    return;
  }
  // Any export attempt (sending/sent/failed), other linked question or merged child protects it.
  const exported = await tx<{ id: string }[]>`
    SELECT id FROM issue_exports WHERE issue_id = ${question.issue_id}::uuid LIMIT 1
  `;
  const linked = await tx<{ id: string }[]>`
    SELECT id FROM questions
    WHERE issue_id = ${question.issue_id}::uuid AND id <> ${question.id}::uuid
    LIMIT 1
  `;
  const children = await tx<{ id: string }[]>`
    SELECT id FROM issues WHERE merged_into = ${question.issue_id}::uuid LIMIT 1
  `;
  if (exported[0] || linked[0] || children[0]) {
    await tx`
      UPDATE issues
      SET status = CASE WHEN status = 'merged' THEN status ELSE 'dismissed' END
      WHERE id = ${question.issue_id}::uuid
    `;
  } else {
    await tx`DELETE FROM issues WHERE id = ${question.issue_id}::uuid`;
  }
}

/**
 * Atomically claims a voice verdict: settles an open question or revises an existing voice
 * answer (reversing its old issue effects in the same transaction). Side effects run afterwards.
 */
export async function claimVoiceAnswer(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
): Promise<VoiceAnswerClaim> {
  const sql = await getSql();
  return sql.begin(async (tx): Promise<VoiceAnswerClaim> => {
    const rows = await tx<Raw[]>`
      SELECT q.* FROM questions q
      JOIN sessions s ON s.id = q.session_id
      WHERE q.id = ${questionId}::uuid AND s.user_id = ${userId}
      FOR UPDATE OF q
    `;
    const row = rows[0];
    if (!row) return { outcome: "already-answered", status: null };
    const question = mapQuestion(row);
    if (question.status === "open") {
      const claimed = await tx<Raw[]>`
        UPDATE questions
        SET status = ${verdict}, answer = '', answered_by = 'voice',
            issue_id = NULL, issue_created = false
        WHERE id = ${questionId}::uuid
        RETURNING *
      `;
      if (!claimed[0]) return { outcome: "already-answered", status: question.status };
      return { outcome: "answered", question: mapQuestion(claimed[0]) };
    }
    if (question.answered_by !== "voice") {
      return { outcome: "already-answered", status: question.status };
    }
    if (question.status === verdict) {
      return { outcome: "unchanged", status: question.status };
    }
    await reverseVoiceAnswerInTx(tx, question);
    const revised = await tx<Raw[]>`
      UPDATE questions
      SET status = ${verdict}, answer = '', answered_by = 'voice',
          issue_id = NULL, issue_created = false
      WHERE id = ${questionId}::uuid
      RETURNING *
    `;
    if (!revised[0]) return { outcome: "already-answered", status: question.status };
    return { outcome: "revised", question: mapQuestion(revised[0]) };
  });
}

/** Claims an open/skipped question for a verdict; returns the full question row or null. */
export async function claimQuestion(
  userId: string,
  questionId: string,
  verdict: "yes" | "no" | "skipped",
  answer = "",
  answeredBy: Question["answered_by"] = "user",
  exec?: DbExecutor,
): Promise<Question | null> {
  const sql = await dbOr(exec);
  const rows = await sql<Raw[]>`
    UPDATE questions q
    SET status = ${verdict}, answer = ${answer}, answered_by = ${answeredBy},
        issue_created = false
    WHERE q.id = ${questionId}::uuid
      AND q.status IN ('open', 'skipped')
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = q.session_id AND s.user_id = ${userId})
    RETURNING q.*
  `;
  return rows[0] ? mapQuestion(rows[0]) : null;
}

export async function linkQuestionToIssue(
  userId: string,
  questionId: string,
  issueId: string,
  created = false,
  requireSettled = false,
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  const rows = await sql<{ id: string }[]>`
    UPDATE questions q SET issue_id = ${issueId}::uuid, issue_created = ${created}
    WHERE q.id = ${questionId}::uuid
      AND (${requireSettled}::boolean = false OR q.status = 'yes')
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = q.session_id AND s.user_id = ${userId}
      )
      AND EXISTS (
        SELECT 1 FROM issues i JOIN sessions si ON si.id = i.session_id
        WHERE i.id = ${issueId}::uuid
          AND i.session_id = q.session_id
          AND si.user_id = ${userId}
      )
    RETURNING q.id
  `;
  if (!rows[0]) {
    throw Object.assign(
      new Error(requireSettled ? "Question is no longer settled" : "Issue not found"),
      {
        statusCode: 404,
      },
    );
  }
}

export async function reopenQuestion(
  userId: string,
  questionId: string,
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  await sql`
    UPDATE questions q SET status = 'open'
    WHERE q.id = ${questionId}::uuid
      AND q.status = 'yes'
      AND EXISTS (SELECT 1 FROM sessions s WHERE s.id = q.session_id AND s.user_id = ${userId})
  `;
}

/* ---------- idempotent AI requests ---------- */

export type AiRequestKind = "transcribe" | "check" | "summary";
const STALE_AI_REQUEST_MS = 15 * 60 * 1000;

export type ClaimAiRequestResult =
  | { state: "claimed"; id: string; token: string }
  | { state: "done"; result: Json | null }
  | { state: "busy" };

/**
 * Claims a client-keyed AI request before any DeepSeek call, usage or domain writes.
 * A completed request returns its stored result; a fresh running one is busy; a
 * stale claim (over 15 minutes) can be taken over. Each claim gets a fresh token so
 * an old worker can never complete or release a newer worker's claim. Missing/not
 * owned sessions are 404.
 */
export async function claimAiRequest(
  userId: string,
  sessionId: string,
  kind: AiRequestKind,
  clientKey: string,
): Promise<ClaimAiRequestResult> {
  const sql = await getSql();
  const staleBefore = new Date(Date.now() - STALE_AI_REQUEST_MS).toISOString();
  const token = crypto.randomUUID();
  const claimed = await sql<{ id: string; token: string }[]>`
    INSERT INTO ai_requests (session_id, client_key, kind, status, claim_token, started_at)
    SELECT s.id, ${clientKey}::uuid, ${kind}, 'running', ${token}::uuid, now()
    FROM sessions s WHERE s.id = ${sessionId}::uuid AND s.user_id = ${userId}
    ON CONFLICT (session_id, kind, client_key) DO UPDATE SET
      status = 'running',
      claim_token = EXCLUDED.claim_token,
      result = NULL,
      completed_at = NULL,
      started_at = now()
    WHERE ai_requests.status = 'running'
      AND ai_requests.started_at < ${staleBefore}::timestamptz
    RETURNING id, claim_token AS token
  `;
  if (claimed[0]?.id) return { state: "claimed", id: claimed[0].id, token: claimed[0].token };
  const existing = await sql<Raw[]>`
    SELECT r.id, r.status, r.result FROM ai_requests r
    JOIN sessions s ON s.id = r.session_id
    WHERE r.session_id = ${sessionId}::uuid
      AND r.kind = ${kind}
      AND r.client_key = ${clientKey}::uuid
      AND s.user_id = ${userId}
    LIMIT 1
  `;
  const row = existing[0];
  if (!row) throw notFound();
  if (str(row["status"]) === "done") return { state: "done", result: json(row["result"]) };
  return { state: "busy" };
}

export async function completeAiRequest(
  userId: string,
  sessionId: string,
  kind: AiRequestKind,
  clientKey: string,
  result: Json,
  claimToken: string,
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  const rows = await sql<{ id: string }[]>`
    UPDATE ai_requests SET
      status = 'done',
      result = ${sql.json(result)},
      completed_at = now()
    WHERE session_id = ${sessionId}::uuid
      AND kind = ${kind}
      AND client_key = ${clientKey}::uuid
      AND claim_token = ${claimToken}::uuid
      AND status = 'running'
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = ai_requests.session_id AND s.user_id = ${userId}
      )
    RETURNING id
  `;
  if (!rows[0]) throw new Error("The AI request is no longer running");
}

export async function releaseAiRequest(
  userId: string,
  sessionId: string,
  kind: AiRequestKind,
  clientKey: string,
  claimToken: string,
  exec?: DbExecutor,
): Promise<void> {
  const sql = await dbOr(exec);
  await sql`
    DELETE FROM ai_requests r
    WHERE r.session_id = ${sessionId}::uuid
      AND r.kind = ${kind}
      AND r.client_key = ${clientKey}::uuid
      AND r.claim_token = ${claimToken}::uuid
      AND r.status = 'running'
      AND EXISTS (
        SELECT 1 FROM sessions s WHERE s.id = r.session_id AND s.user_id = ${userId}
      )
  `;
}

/* ---------- tracker connections ---------- */

export async function getTrackerConnections(userId: string): Promise<TrackerSummary[]> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT target, account, default_destination, default_destination_label, linear_settings
    FROM tracker_connections WHERE user_id = ${userId} ORDER BY target
  `;
  return rows.map((row) => ({
    target: str(row["target"], "github") as TrackerSummary["target"],
    account: str(row["account"]),
    default_destination: nullableStr(row["default_destination"]),
    default_destination_label: nullableStr(row["default_destination_label"]),
    linear_settings: normalizeLinearSettings(row["linear_settings"]),
  }));
}

export async function upsertTrackerConnection(
  userId: string,
  target: "github" | "linear",
  account: string,
  encryptedKey: string,
): Promise<void> {
  const sql = await getSql();
  await sql`
    INSERT INTO tracker_connections (user_id, target, account, encrypted_key)
    VALUES (${userId}, ${target}, ${account}, ${encryptedKey})
    ON CONFLICT (user_id, target) DO UPDATE SET
      account = EXCLUDED.account,
      encrypted_key = EXCLUDED.encrypted_key
  `;
}

export async function getTrackerKey(
  userId: string,
  target: "github" | "linear",
): Promise<string | null> {
  const sql = await getSql();
  const rows = await sql<{ encrypted_key: string }[]>`
    SELECT encrypted_key FROM tracker_connections
    WHERE user_id = ${userId} AND target = ${target} LIMIT 1
  `;
  return rows[0]?.encrypted_key ?? null;
}

export async function setTrackerDefault(
  userId: string,
  target: "github" | "linear",
  destinationId: string,
  destinationLabel: string,
): Promise<void> {
  const sql = await getSql();
  const rows = await sql<{ target: string }[]>`
    UPDATE tracker_connections
    SET default_destination = ${destinationId}, default_destination_label = ${destinationLabel}
    WHERE user_id = ${userId} AND target = ${target}
    RETURNING target
  `;
  if (!rows[0]) throw new Error("Tracker is not connected");
}

export async function getLinearSettings(userId: string): Promise<LinearSettings> {
  const sql = await getSql();
  const rows = await sql<{ linear_settings: unknown }[]>`
    SELECT linear_settings FROM tracker_connections
    WHERE user_id = ${userId} AND target = 'linear' LIMIT 1
  `;
  return rows[0] ? normalizeLinearSettings(rows[0].linear_settings) : defaultLinearSettings();
}

export async function saveLinearTeamDefaults(
  userId: string,
  teamId: string,
  defaults: LinearTeamDefaults,
): Promise<void> {
  const sql = await getSql();
  // One atomic UPDATE: merge this team into linear_settings.teams without overwriting sibling keys.
  const rows = await sql<{ target: string }[]>`
    UPDATE tracker_connections
    SET linear_settings = (
      CASE WHEN jsonb_typeof(linear_settings) = 'object' THEN linear_settings ELSE '{}'::jsonb END
    ) || jsonb_build_object(
      'teams',
      (
        CASE
          WHEN jsonb_typeof(linear_settings -> 'teams') = 'object' THEN linear_settings -> 'teams'
          ELSE '{}'::jsonb
        END
      ) || jsonb_build_object(${teamId}::text, ${sql.json(defaults as unknown as Json)}::jsonb)
    )
    WHERE user_id = ${userId} AND target = 'linear'
    RETURNING target
  `;
  if (!rows[0]) throw new Error("Tracker is not connected");
}

export async function setLinearAiSuggestions(userId: string, enabled: boolean): Promise<void> {
  const sql = await getSql();
  const rows = await sql<{ target: string }[]>`
    UPDATE tracker_connections
    SET linear_settings = (
      CASE WHEN jsonb_typeof(linear_settings) = 'object' THEN linear_settings ELSE '{}'::jsonb END
    ) || jsonb_build_object('aiSuggestions', ${enabled}::boolean)
    WHERE user_id = ${userId} AND target = 'linear'
    RETURNING target
  `;
  if (!rows[0]) throw new Error("Tracker is not connected");
}

export async function removeTrackerConnection(
  userId: string,
  target: "github" | "linear",
): Promise<void> {
  const sql = await getSql();
  await sql`DELETE FROM tracker_connections WHERE user_id = ${userId} AND target = ${target}`;
}

/* ---------- tracker sending ---------- */

export async function getIssueForSend(
  userId: string,
  issueId: string,
): Promise<{ issue: FullIssue; sessionTitle: string } | null> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT i.*, s.title AS session_title
    FROM issues i JOIN sessions s ON s.id = i.session_id
    WHERE i.id = ${issueId}::uuid AND s.user_id = ${userId}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) return null;
  const sightings = await sql<Raw[]>`
    SELECT * FROM issue_sightings WHERE issue_id = ${issueId}::uuid ORDER BY at_ms, id
  `;
  const issue: FullIssue = {
    ...mapIssue(row),
    sightings: sightings.map(mapSighting),
  };
  return { issue, sessionTitle: str(row["session_title"]) };
}

export async function getIssueExport(
  userId: string,
  issueId: string,
  target: "github" | "linear",
): Promise<IssueExport | null> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT e.* FROM issue_exports e
    JOIN issues i ON i.id = e.issue_id
    JOIN sessions s ON s.id = i.session_id
    WHERE e.issue_id = ${issueId}::uuid AND e.target = ${target} AND s.user_id = ${userId}
    LIMIT 1
  `;
  return rows[0] ? mapExport(rows[0]) : null;
}

export async function claimIssueExport(
  userId: string,
  issueId: string,
  target: "github" | "linear",
  destination: string,
  destinationLabel: string,
): Promise<{ row: IssueExport | null; existing: IssueExport | null }> {
  const sql = await getSql();
  const attemptedAt = new Date().toISOString();
  const inserted = await sql<Raw[]>`
    INSERT INTO issue_exports (issue_id, target, destination, destination_label, status, error, attempted_at)
    SELECT i.id, ${target}, ${destination}, ${destinationLabel}, 'sending', NULL, ${attemptedAt}
    FROM issues i JOIN sessions s ON s.id = i.session_id
    WHERE i.id = ${issueId}::uuid AND s.user_id = ${userId}
    ON CONFLICT (issue_id, target) DO NOTHING
    RETURNING *
  `;
  if (inserted[0]) return { row: mapExport(inserted[0]), existing: null };
  const existing = await getIssueExport(userId, issueId, target);
  return { row: null, existing };
}

export async function retryIssueExport(
  userId: string,
  existing: IssueExport,
): Promise<IssueExport | null> {
  const sql = await getSql();
  const attemptedAt = new Date().toISOString();
  const rows = await sql<Raw[]>`
    UPDATE issue_exports e
    SET status = 'sending', error = NULL, attempted_at = ${attemptedAt}
    WHERE e.id = ${existing.id}::uuid
      AND e.attempted_at = ${existing.attempted_at}
      AND EXISTS (
        SELECT 1 FROM issues i JOIN sessions s ON s.id = i.session_id
        WHERE i.id = e.issue_id AND s.user_id = ${userId}
      )
    RETURNING e.*
  `;
  return rows[0] ? mapExport(rows[0]) : null;
}

export async function markIssueExportSent(
  userId: string,
  exportId: string,
  sent: { ref: string; url: string },
  destination?: { id: string; label: string },
): Promise<void> {
  const sql = await getSql();
  try {
    await sql`
      UPDATE issue_exports e SET
        status = 'sent',
        external_ref = ${sent.ref},
        url = ${sent.url},
        destination = COALESCE(${destination?.id ?? null}, e.destination),
        destination_label = COALESCE(${destination?.label ?? null}, e.destination_label)
      WHERE e.id = ${exportId}::uuid
        AND EXISTS (
          SELECT 1 FROM issues i JOIN sessions s ON s.id = i.session_id
          WHERE i.id = e.issue_id AND s.user_id = ${userId}
        )
    `;
  } catch (error) {
    console.error(
      "Could not record the sent issue",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function markIssueExportFailed(
  userId: string,
  exportId: string,
  message: string,
): Promise<void> {
  const sql = await getSql();
  await sql`
    UPDATE issue_exports e SET status = 'failed', error = ${message}
    WHERE e.id = ${exportId}::uuid
      AND EXISTS (
        SELECT 1 FROM issues i JOIN sessions s ON s.id = i.session_id
        WHERE i.id = e.issue_id AND s.user_id = ${userId}
      )
  `;
}
