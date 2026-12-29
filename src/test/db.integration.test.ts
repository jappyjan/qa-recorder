// @vitest-environment node
import { randomUUID } from "node:crypto";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createSessionCookieForTest } from "./test-helpers";
import { ANALYST_PROMPT, SAME_PROMPT, SUMMARY_PROMPT } from "@/lib/ai-prompts";
import * as data from "@/lib/data.server";
import { closeDb, ensureSchema, getSql } from "@/lib/db.server";
import { handleFileApi, handleTusRequest } from "@/lib/files.server";
import { MIGRATIONS } from "@/lib/migrations.server";

const TEST_URL = process.env["TEST_DATABASE_URL"];
const run = TEST_URL ? describe : describe.skip;

const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const USER_A = `it-user-a-${suffix}`;
const USER_B = `it-user-b-${suffix}`;
let recordings = "";

function chatReply(value: unknown) {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(value) }, finish_reason: "stop" }],
    usage: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, completion_tokens: 5 },
  });
}

function systemOf(init?: RequestInit): string {
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    messages?: { content?: unknown }[];
  };
  const content = body.messages?.[0]?.content;
  return typeof content === "string" ? content : "";
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for condition");
}

run("Postgres data layer (TEST_DATABASE_URL)", () => {
  beforeAll(async () => {
    process.env["DATABASE_URL"] = TEST_URL;
    recordings = await mkdtemp(join(tmpdir(), "snag-it-recordings-"));
    process.env["RECORDINGS_DIR"] = recordings;
    process.env["SESSION_SECRET"] = "integration-session-secret-0123456789abcdef";
    process.env["APP_URL"] = "http://localhost:3000";
    await ensureSchema();
    await ensureSchema();
  });

  afterAll(async () => {
    try {
      const sql = await getSql();
      await sql`DELETE FROM sessions WHERE user_id IN (${USER_A}, ${USER_B})`;
      await sql`DELETE FROM tracker_connections WHERE user_id IN (${USER_A}, ${USER_B})`;
    } finally {
      await closeDb();
      await rm(recordings, { recursive: true, force: true });
    }
  });

  it("creates the clean schema without Supabase objects", async () => {
    const sql = await getSql();
    const tables = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' ORDER BY table_name
    `;
    expect(tables.map((t) => t.table_name)).toEqual([
      "ai_requests",
      "issue_exports",
      "issue_sightings",
      "issues",
      "markers",
      "media_files",
      "oauth_access_tokens",
      "oauth_authorization_codes",
      "oauth_clients",
      "oauth_refresh_tokens",
      "questions",
      "schema_migrations",
      "sessions",
      "tracker_connections",
      "transcript_segments",
    ]);
    const migrations = await sql<{ id: string }[]>`SELECT id FROM schema_migrations ORDER BY id`;
    expect(migrations.map((m) => m.id)).toEqual([
      "0001_initial_schema",
      "0002_linear_settings",
      "0002_mcp_oauth",
      "0002_offline_idempotency",
      "0003_ai_request_claim_token",
      "0003_drop_mcp_tokens",
      "0004_voice_answer_revisions",
    ]);
    const claimColumns = await sql<{ column_name: string }[]>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'ai_requests'
        AND column_name = 'claim_token'
    `;
    expect(claimColumns).toHaveLength(1);
    const rls = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      SELECT relname, relrowsecurity FROM pg_class
      WHERE relname IN (SELECT table_name FROM information_schema.tables WHERE table_schema = 'public')
        AND relnamespace = 'public'::regnamespace AND relkind = 'r'
    `;
    expect(rls.every((row) => row.relrowsecurity === false)).toBe(true);
  });

  it("migrates fresh, 0001-only and old-0002 databases to ai_requests.claim_token", async () => {
    const baseUrl = new URL(TEST_URL!);
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = "/postgres";
    const admin = postgres(adminUrl.toString(), { max: 1, onnotice: () => undefined });
    const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const names = {
      fresh: `snag_mig_fresh_${suffix}`,
      base: `snag_mig_base_${suffix}`,
      old: `snag_mig_old_${suffix}`,
    };
    const scenarioUrl = (name: string) => {
      const url = new URL(baseUrl);
      url.pathname = `/${name}`;
      return url.toString();
    };
    const createDatabase = async (name: string) => {
      await admin.unsafe(`CREATE DATABASE "${name}"`);
    };
    const seed = async (name: string, migrations: { id: string; sql: string }[]) => {
      const connection = postgres(scenarioUrl(name), { max: 1, onnotice: () => undefined });
      await connection.unsafe(`
        CREATE TABLE schema_migrations (
          id text PRIMARY KEY,
          applied_at timestamptz NOT NULL DEFAULT now()
        );
      `);
      for (const migration of migrations) {
        await connection.unsafe(migration.sql);
        await connection`INSERT INTO schema_migrations (id) VALUES (${migration.id})`;
      }
      await connection.end({ timeout: 5 });
    };
    try {
      for (const name of Object.values(names)) await createDatabase(name);
      await seed(names.base, [MIGRATIONS[0]!]);
      const old0002 = MIGRATIONS[1]!.sql.replace(/^\s*claim_token[^\n]*\n/m, "");
      expect(old0002).not.toContain("claim_token");
      await seed(names.old, [MIGRATIONS[0]!, { id: MIGRATIONS[1]!.id, sql: old0002 }]);

      const oldSeed = postgres(scenarioUrl(names.old), { max: 1, onnotice: () => undefined });
      const before = await oldSeed<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'ai_requests'
          AND column_name = 'claim_token'
      `;
      expect(before).toHaveLength(0);
      await oldSeed.end({ timeout: 5 });

      for (const [scenario, name] of Object.entries(names)) {
        process.env["DATABASE_URL"] = scenarioUrl(name);
        await closeDb();
        await ensureSchema();
        const sql = await getSql();
        const columns = await sql<
          { column_name: string; is_nullable: string; column_default: string | null }[]
        >`
          SELECT column_name, is_nullable, column_default
          FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'ai_requests'
            AND column_name = 'claim_token'
        `;
        expect(columns, scenario).toHaveLength(1);
        expect(columns[0]?.is_nullable, scenario).toBe("NO");
        expect(columns[0]?.column_default, scenario).toContain("gen_random_uuid");
        const applied = await sql<{ id: string }[]>`
          SELECT id FROM schema_migrations ORDER BY id
        `;
        expect(
          applied.map((row) => row.id),
          scenario,
        ).toEqual([
          "0001_initial_schema",
          "0002_linear_settings",
          "0002_mcp_oauth",
          "0002_offline_idempotency",
          "0003_ai_request_claim_token",
          "0003_drop_mcp_tokens",
          "0004_voice_answer_revisions",
        ]);
        await closeDb();
      }
    } finally {
      await closeDb();
      process.env["DATABASE_URL"] = TEST_URL;
      await ensureSchema();
      for (const name of Object.values(names)) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined);
      }
      await admin.end({ timeout: 5 });
    }
  });

  it("scopes sessions, issues and sightings to their owner", async () => {
    const sessionA = await data.createSessionRecord(USER_A, {
      title: "Owner A session",
      brief: "brief",
      language: "en",
      surface: "window",
    });
    const sessionB = await data.createSessionRecord(USER_B, {
      title: "Owner B session",
      brief: "",
      language: "en",
      surface: null,
    });

    const listA = await data.listSessions(USER_A, 1, 30);
    const listB = await data.listSessions(USER_B, 1, 30);
    expect(listA.sessions.map((s) => s.id)).toEqual([sessionA]);
    expect(listA.total).toBe(1);
    expect(listB.sessions.map((s) => s.id)).toEqual([sessionB]);

    expect(await data.getSessionBundle(USER_B, sessionA)).toBeNull();

    const issue = await data.createIssueRecord(USER_A, {
      sessionId: sessionA,
      title: "Button does nothing",
      description: "clicked it",
      source: "user",
      severity: "high",
      type: "functional",
      atMs: 1200,
      region: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
    });
    expect(issue.at_ms).toBe(1200);
    expect(issue.region).toEqual({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 });

    await expect(
      data.createIssueRecord(USER_B, { sessionId: sessionA, title: "intrusion" }),
    ).rejects.toThrow();
    await expect(data.updateIssueRecord(USER_B, issue.id, { title: "hacked" })).rejects.toThrow();
    await expect(data.setIssuesStatus(USER_B, [issue.id], "dismissed")).rejects.toThrow();
    await expect(
      data.addSightingRecords(USER_B, [
        { sessionId: sessionA, issueId: issue.id, source: "speech", atMs: 1 },
      ]),
    ).rejects.toThrow();
    await expect(data.getLiveState(USER_B, sessionA)).rejects.toThrow();
    await expect(data.deleteSessionRecord(USER_B, sessionA)).resolves.toBeUndefined();

    await data.updateIssueRecord(USER_A, issue.id, { title: "Renamed", severity: "critical" });
    await data.setIssuesStatus(USER_A, [issue.id], "dismissed");
    await data.setIssuesStatus(USER_A, [issue.id], "open");
    await data.addSightingRecords(USER_A, [
      { sessionId: sessionA, issueId: issue.id, source: "speech", atMs: 1500, quote: "it broke" },
    ]);
    const bundle = await data.getSessionBundle(USER_A, sessionA);
    expect(bundle?.issues).toHaveLength(1);
    expect(bundle?.issues[0]).toMatchObject({ title: "Renamed", severity: "critical" });
    expect(bundle?.issues[0]?.sightings).toHaveLength(1);

    // A second issue can be merged into the first, then a sighting separated again.
    const second = await data.createIssueRecord(USER_A, {
      sessionId: sessionA,
      title: "Second problem",
      description: "details",
      source: "picture",
      severity: "critical",
      type: "visual",
      atMs: 2000,
    });
    await expect(data.mergeIssueRecords(USER_B, issue.id, [second.id])).rejects.toThrow();
    await data.mergeIssueRecords(USER_A, issue.id, [second.id]);
    const merged = await data.getSessionBundle(USER_A, sessionA);
    expect(merged?.issues.find((i) => i.id === second.id)?.status).toBe("merged");
    expect(merged?.issues.find((i) => i.id === issue.id)?.sightings).toHaveLength(2);
    const sighting = merged!.issues.find((i) => i.id === issue.id)!.sightings[0]!;
    await expect(data.separateSightingRecord(USER_B, sighting.id)).rejects.toThrow();
    const createdId = await data.separateSightingRecord(USER_A, sighting.id);
    const afterSeparate = await data.getSessionBundle(USER_A, sessionA);
    expect(afterSeparate?.issues.some((i) => i.id === createdId)).toBe(true);
    expect(afterSeparate?.issues.find((i) => i.id === issue.id)?.sightings).toHaveLength(1);
  });

  it("keeps AI usage, transcript, questions and tracker keys per user", async () => {
    const sessionA = await data.createSessionRecord(USER_A, {
      title: "Usage session",
      brief: "",
      language: "en",
      surface: null,
    });
    await data.addUsageRecord(USER_A, sessionA, {
      checks: 2,
      input: 100,
      output: 20,
      speechMs: 500,
      cost: 0.012345,
    });
    await data.addUsageRecord(USER_B, sessionA, { checks: 99, cost: 50 });
    await data.insertTranscriptSegment(USER_A, sessionA, {
      startMs: 0,
      endMs: 1000,
      text: "hello",
    });
    await expect(
      data.insertTranscriptSegment(USER_B, sessionA, { startMs: 0, endMs: 1, text: "no" }),
    ).rejects.toThrow();

    const session = await data.getSession(USER_A, sessionA);
    expect(session?.ai_checks).toBe(2);
    expect(session?.ai_speech_ms).toBe(500);
    expect(session?.ai_cost_usd).toBeCloseTo(0.012345, 6);

    const sql = await getSql();
    const questions = await sql<{ id: string }[]>`
      INSERT INTO questions (session_id, question, candidate, at_ms)
      VALUES (${sessionA}::uuid, 'Is it broken?', ${sql.json({ title: "Broken" })}, 100)
      RETURNING id
    `;
    const questionId = questions[0]!.id;
    expect(await data.claimQuestion(USER_B, questionId, "yes")).toBeNull();
    expect(await data.getQuestionForUser(USER_B, questionId)).toBeNull();
    const claimed = await data.claimQuestion(USER_A, questionId, "no", "not a bug");
    expect(claimed?.status).toBe("no");
    expect(await data.getQuestionForUser(USER_A, questionId)).toMatchObject({
      question: "Is it broken?",
      session_id: sessionA,
    });

    await data.upsertTrackerConnection(USER_A, "github", "octocat", "sealed-a");
    await data.upsertTrackerConnection(USER_A, "github", "octocat2", "sealed-a2");
    await expect(data.getTrackerKey(USER_B, "github")).resolves.toBeNull();
    await expect(data.getTrackerKey(USER_A, "github")).resolves.toBe("sealed-a2");
    await data.setTrackerDefault(USER_A, "github", "me/app", "me/app");
    await expect(data.setTrackerDefault(USER_B, "github", "x", "x")).rejects.toThrow();
    expect(await data.getTrackerConnections(USER_A)).toEqual([
      {
        target: "github",
        account: "octocat2",
        default_destination: "me/app",
        default_destination_label: "me/app",
        linear_settings: { aiSuggestions: true, teams: {} },
      },
    ]);
    expect(await data.getTrackerConnections(USER_B)).toEqual([]);
    await data.removeTrackerConnection(USER_B, "github");
    expect(await data.getTrackerKey(USER_A, "github")).toBe("sealed-a2");
    await data.removeTrackerConnection(USER_A, "github");
    await expect(data.getTrackerKey(USER_A, "github")).resolves.toBeNull();

    await expect(data.markSessionReady(USER_B, sessionA, 1000)).resolves.toBeUndefined();
    expect((await data.getSession(USER_A, sessionA))?.status).toBe("recording");
    await data.markSessionReady(USER_A, sessionA, 1000);
    expect((await data.getSession(USER_A, sessionA))?.status).toBe("ready");
  });

  it("stores Linear defaults and the AI toggle per user and keeps them when replacing the key", async () => {
    const defaults = {
      projectId: "p1",
      projectName: "Mobile App",
      labelIds: ["l1", "l2"],
      labelNames: ["Bug", "iOS"],
      assigneeId: "m1",
      assigneeName: "Jan",
      stateId: "s1",
      stateName: "Triage",
      priorityPolicy: "high" as const,
    };
    await data.upsertTrackerConnection(USER_A, "linear", "linear-a", "sealed-linear-a");
    expect(await data.getLinearSettings(USER_A)).toEqual({ aiSuggestions: true, teams: {} });
    expect(await data.getLinearSettings(USER_B)).toEqual({ aiSuggestions: true, teams: {} });

    await expect(data.saveLinearTeamDefaults(USER_B, "team-1", defaults)).rejects.toThrow(
      "Tracker is not connected",
    );
    await expect(data.setLinearAiSuggestions(USER_B, false)).rejects.toThrow(
      "Tracker is not connected",
    );

    await data.saveLinearTeamDefaults(USER_A, "team-1", defaults);
    expect(await data.getLinearSettings(USER_A)).toEqual({
      aiSuggestions: true,
      teams: { "team-1": defaults },
    });
    expect(await data.getLinearSettings(USER_B)).toEqual({ aiSuggestions: true, teams: {} });

    await data.setLinearAiSuggestions(USER_A, false);
    expect(await data.getLinearSettings(USER_A)).toEqual({
      aiSuggestions: false,
      teams: { "team-1": defaults },
    });

    // Saving one team keeps sibling teams and the AI toggle.
    const secondDefaults = { ...defaults, labelIds: ["l3"], labelNames: ["UI"] };
    await data.saveLinearTeamDefaults(USER_A, "team-2", secondDefaults);
    expect(await data.getLinearSettings(USER_A)).toEqual({
      aiSuggestions: false,
      teams: { "team-1": defaults, "team-2": secondDefaults },
    });

    // Replacing the key keeps the saved defaults and AI toggle.
    await data.upsertTrackerConnection(USER_A, "linear", "linear-a2", "sealed-linear-a2");
    expect(await data.getTrackerKey(USER_A, "linear")).toBe("sealed-linear-a2");
    expect(await data.getTrackerConnections(USER_A)).toEqual([
      {
        target: "linear",
        account: "linear-a2",
        default_destination: null,
        default_destination_label: null,
        linear_settings: {
          aiSuggestions: false,
          teams: { "team-1": defaults, "team-2": secondDefaults },
        },
      },
    ]);

    // A second user with a Linear connection has separate settings.
    await data.upsertTrackerConnection(USER_B, "linear", "linear-b", "sealed-linear-b");
    const other = {
      ...defaults,
      projectId: null,
      projectName: null,
      labelIds: [],
      labelNames: [],
      assigneeId: null,
      assigneeName: null,
      stateId: null,
      stateName: null,
      priorityPolicy: "none" as const,
    };
    await data.saveLinearTeamDefaults(USER_B, "team-2", other);
    expect(await data.getLinearSettings(USER_B)).toEqual({
      aiSuggestions: true,
      teams: { "team-2": other },
    });
    expect(await data.getLinearSettings(USER_A)).toEqual({
      aiSuggestions: false,
      teams: { "team-1": defaults, "team-2": secondDefaults },
    });

    // Corrupt stored settings read as defaults, and the atomic updates still recover cleanly.
    const sql = await getSql();
    await sql`
      UPDATE tracker_connections SET linear_settings = '"corrupt"'::jsonb
      WHERE user_id = ${USER_A} AND target = 'linear'
    `;
    expect(await data.getLinearSettings(USER_A)).toEqual({ aiSuggestions: true, teams: {} });
    await data.saveLinearTeamDefaults(USER_A, "team-1", defaults);
    expect(await data.getLinearSettings(USER_A)).toEqual({
      aiSuggestions: true,
      teams: { "team-1": defaults },
    });

    await data.removeTrackerConnection(USER_B, "linear");
    await data.removeTrackerConnection(USER_A, "linear");
    expect(await data.getLinearSettings(USER_A)).toEqual({ aiSuggestions: true, teams: {} });
  });

  it("serves private files and TUS uploads only to the owning session's user", async () => {
    const sessionA = await data.createSessionRecord(USER_A, {
      title: "Files session",
      brief: "",
      language: "en",
      surface: null,
    });
    const cookieA = await createSessionCookieForTest(USER_A, "a@example.com");
    const cookieB = await createSessionCookieForTest(USER_B, "b@example.com");

    const shotUrl = new URL(`http://localhost:3000/api/files/${sessionA}/shots/s.jpg`);
    const upload = await handleFileApi(
      new Request(shotUrl, { method: "PUT", headers: { cookie: cookieA }, body: "jpeg-data" }),
      shotUrl,
    );
    expect(upload.status).toBe(200);
    const readA = await handleFileApi(
      new Request(shotUrl, { headers: { cookie: cookieA, range: "bytes=0-3" } }),
      shotUrl,
    );
    expect(readA.status).toBe(206);
    expect(await readA.text()).toBe("jpeg");
    const readB = await handleFileApi(
      new Request(shotUrl, { headers: { cookie: cookieB } }),
      shotUrl,
    );
    expect(readB.status).toBe(404);

    // TUS: create + PATCH moves the finished upload into <sessionId>/media/video.webm.
    const objectName = `${sessionA}/media/video.webm`;
    const metadata = `objectName ${Buffer.from(objectName).toString("base64")}`;
    const create = await handleTusRequest(
      new Request("http://localhost:3000/files", {
        method: "POST",
        headers: {
          cookie: cookieA,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": "11",
          "Upload-Metadata": metadata,
        },
      }),
    );
    expect(create.status).toBe(201);
    const location = create.headers.get("location") ?? "";
    expect(location).toContain("http://localhost:3000/files/");
    const patch = await handleTusRequest(
      new Request(location, {
        method: "PATCH",
        headers: {
          cookie: cookieA,
          "Tus-Resumable": "1.0.0",
          "Upload-Offset": "0",
          "Content-Type": "application/offset+octet-stream",
        },
        body: "hello world",
      }),
    );
    expect(patch.status).toBe(204);
    const mediaUrl = new URL(`http://localhost:3000/api/files/${objectName}`);
    const media = await handleFileApi(
      new Request(mediaUrl, { headers: { cookie: cookieA } }),
      mediaUrl,
    );
    expect(await media.text()).toBe("hello world");
    const wrongUser = await handleFileApi(
      new Request(mediaUrl, { headers: { cookie: cookieB } }),
      mediaUrl,
    );
    expect(wrongUser.status).toBe(404);

    const denied = await handleTusRequest(
      new Request("http://localhost:3000/files", {
        method: "POST",
        headers: {
          cookie: cookieB,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": "4",
          "Upload-Metadata": metadata,
        },
      }),
    );
    expect(denied.status).toBe(403);
  });

  it("deletes a session's rows with cascade", async () => {
    const sessionA = await data.createSessionRecord(USER_A, {
      title: "To delete",
      brief: "",
      language: "en",
      surface: null,
    });
    await data.createIssueRecord(USER_A, { sessionId: sessionA, title: "Gone soon" });
    await data.deleteSessionRecord(USER_A, sessionA);
    expect(await data.getSession(USER_A, sessionA)).toBeNull();
    const sql = await getSql();
    const rows = await sql`SELECT id FROM issues WHERE session_id = ${sessionA}::uuid`;
    expect(rows).toHaveLength(0);
  });

  it("scopes question links and issue export updates to the owning user and session", async () => {
    const sessionA = await data.createSessionRecord(USER_A, {
      title: "Link session A",
      brief: "",
      language: "en",
      surface: null,
    });
    const sessionA2 = await data.createSessionRecord(USER_A, {
      title: "Link session A2",
      brief: "",
      language: "en",
      surface: null,
    });
    const sessionB = await data.createSessionRecord(USER_B, {
      title: "Link session B",
      brief: "",
      language: "en",
      surface: null,
    });
    const issueA = await data.createIssueRecord(USER_A, {
      sessionId: sessionA,
      title: "Own issue",
    });
    const issueA2 = await data.createIssueRecord(USER_A, {
      sessionId: sessionA2,
      title: "Other session issue",
    });
    const issueB = await data.createIssueRecord(USER_B, { sessionId: sessionB, title: "B issue" });
    const sql = await getSql();
    const questions = await sql<{ id: string }[]>`
      INSERT INTO questions (session_id, question, candidate, at_ms)
      VALUES (${sessionA}::uuid, 'Link me?', ${sql.json({ title: "Link" })}, 50)
      RETURNING id
    `;
    const questionId = questions[0]!.id;
    await expect(data.linkQuestionToIssue(USER_B, questionId, issueA.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(data.linkQuestionToIssue(USER_A, questionId, issueB.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(data.linkQuestionToIssue(USER_A, questionId, issueA2.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await data.linkQuestionToIssue(USER_A, questionId, issueA.id);
    const linked = await sql<{ issue_id: string | null }[]>`
      SELECT issue_id FROM questions WHERE id = ${questionId}::uuid
    `;
    expect(linked[0]?.issue_id).toBe(issueA.id);

    const claim = await data.claimIssueExport(USER_A, issueA.id, "github", "me/app", "me/app");
    expect(claim.row?.status).toBe("sending");
    const exportId = claim.row!.id;
    await data.markIssueExportSent(USER_B, exportId, { ref: "#9", url: "https://example.com/9" });
    expect((await data.getIssueExport(USER_A, issueA.id, "github"))?.status).toBe("sending");
    await data.markIssueExportFailed(USER_B, exportId, "hacked");
    expect((await data.getIssueExport(USER_A, issueA.id, "github"))?.error).toBeNull();
    await data.markIssueExportSent(USER_A, exportId, { ref: "#1", url: "https://example.com/1" });
    expect(await data.getIssueExport(USER_A, issueA.id, "github")).toMatchObject({
      status: "sent",
      external_ref: "#1",
      url: "https://example.com/1",
    });
    await data.markIssueExportFailed(USER_B, exportId, "hacked");
    expect((await data.getIssueExport(USER_A, issueA.id, "github"))?.status).toBe("sent");
    await data.markIssueExportFailed(USER_A, exportId, "boom");
    expect(await data.getIssueExport(USER_A, issueA.id, "github")).toMatchObject({
      status: "failed",
      error: "boom",
    });
  });

  it("adds one sighting when an AI confirmation is the same moment as its question", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          { message: { content: JSON.stringify({ same_as: "I1" }) }, finish_reason: "stop" },
        ],
        usage: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, completion_tokens: 5 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { settleQuestion } = await import("@/lib/ai.server");
      const sessionId = await data.createSessionRecord(USER_A, {
        title: "Confirmation session",
        brief: "",
        language: "en",
        surface: null,
      });
      const existing = await data.createIssueRecord(USER_A, {
        sessionId,
        title: "Broken button",
        description: "details",
        source: "picture",
        severity: "high",
        type: "functional",
        atMs: 100,
      });
      const sql = await getSql();
      const candidate = {
        title: "Broken button",
        description: "details",
        type: "functional",
        severity: "high",
        confidence: 0.5,
        source: "picture",
        quote: "q",
      };
      const insertQuestion = async () => {
        const rows = await sql<{ id: string }[]>`
          INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
          VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100, NULL, NULL)
          RETURNING id
        `;
        return rows[0]!.id;
      };
      const countSightings = async () => {
        const rows = await sql<{ count: number }[]>`
          SELECT count(*)::int AS count FROM issue_sightings WHERE issue_id = ${existing.id}::uuid
        `;
        return rows[0]!.count;
      };

      // Same moment as the question: settleQuestion must not add a second sighting.
      const firstQuestion = await insertQuestion();
      const resolved = await settleQuestion(USER_A, firstQuestion, "yes", {
        answer: "yes",
        confirmation: {
          source: "picture",
          atMs: 100,
          quote: "q",
          region: null,
          screenshotPath: null,
          note: "seen again",
        },
      });
      expect(resolved).toBe(existing.id);
      expect(await countSightings()).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // A later confirmation is a distinct moment: question moment + confirmation, still no duplicate.
      const secondQuestion = await insertQuestion();
      await settleQuestion(USER_A, secondQuestion, "yes", {
        answer: "yes",
        confirmation: {
          source: "picture",
          atMs: 200,
          quote: "later",
          region: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
          screenshotPath: null,
          note: "seen later",
        },
      });
      expect(await countSightings()).toBe(3);

      // A new issue confirmed at its own moment gets no redundant sighting row.
      const freshSession = await data.createSessionRecord(USER_A, {
        title: "Fresh confirmation session",
        brief: "",
        language: "en",
        surface: null,
      });
      const freshQuestionRows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
        VALUES (${freshSession}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100, NULL, NULL)
        RETURNING id
      `;
      const freshQuestion = freshQuestionRows[0]!.id;
      const newIssueId = await settleQuestion(USER_A, freshQuestion, "yes", {
        answer: "yes",
        confirmation: {
          source: "picture",
          atMs: 100,
          quote: "q",
          region: null,
          screenshotPath: null,
          note: "seen again",
        },
      });
      expect(newIssueId).toBeTruthy();
      const freshBundle = await data.getSessionBundle(USER_A, freshSession);
      expect(freshBundle?.issues[0]?.sightings ?? []).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("accepts client session ids and replays markers, issues and transcripts exactly once", async () => {
    const sql = await getSql();
    const clientId = randomUUID();
    const first = await data.createSessionRecord(USER_A, {
      id: clientId,
      title: "Offline session",
      brief: "brief",
      language: "nl",
      surface: "window",
    });
    expect(first).toBe(clientId);
    const replay = await data.createSessionRecord(USER_A, {
      id: clientId,
      title: "Changed",
      brief: "changed",
      language: "en",
      surface: "monitor",
    });
    expect(replay).toBe(clientId);
    expect(await data.getSession(USER_A, clientId)).toMatchObject({
      title: "Offline session",
      brief: "brief",
      language: "nl",
      surface: "window",
    });
    await expect(
      data.createSessionRecord(USER_B, {
        id: clientId,
        title: "Hijack",
        brief: "",
        language: "en",
        surface: null,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    const generated = await data.createSessionRecord(USER_A, {
      title: "Online",
      brief: "",
      language: "en",
      surface: null,
    });
    expect(generated).not.toBe(clientId);

    const markerKey = randomUUID();
    const marker1 = await data.addMarkerRecord(USER_A, clientId, 1000, markerKey);
    const marker2 = await data.addMarkerRecord(USER_A, clientId, 2000, markerKey);
    expect(marker2).toBe(marker1);
    const marker3 = await data.addMarkerRecord(USER_A, clientId, 3000, randomUUID());
    expect(marker3).not.toBe(marker1);
    const markers = await sql<{ at_ms: number }[]>`
      SELECT at_ms FROM markers WHERE session_id = ${clientId}::uuid ORDER BY at_ms
    `;
    expect(markers.map((row) => row.at_ms)).toEqual([1000, 3000]);
    await expect(data.addMarkerRecord(USER_B, clientId, 1, randomUUID())).rejects.toMatchObject({
      statusCode: 404,
    });

    const issueKey = randomUUID();
    const issue1 = await data.createIssueRecord(USER_A, {
      sessionId: clientId,
      title: "First",
      clientKey: issueKey,
    });
    const issue2 = await data.createIssueRecord(USER_A, {
      sessionId: clientId,
      title: "Overwrite",
      clientKey: issueKey,
    });
    expect(issue2.id).toBe(issue1.id);
    expect(issue2.title).toBe("First");
    const issueRows = await sql`SELECT id FROM issues WHERE session_id = ${clientId}::uuid`;
    expect(issueRows).toHaveLength(1);
    await expect(
      data.createIssueRecord(USER_B, {
        sessionId: clientId,
        title: "Hijack",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 404 });

    const transcriptKey = randomUUID();
    await data.insertTranscriptSegment(USER_A, clientId, {
      startMs: 0,
      endMs: 500,
      text: "hello",
      clientKey: transcriptKey,
    });
    await data.insertTranscriptSegment(USER_A, clientId, {
      startMs: 0,
      endMs: 500,
      text: "hello again",
      clientKey: transcriptKey,
    });
    await data.insertTranscriptSegment(USER_A, clientId, {
      startMs: 600,
      endMs: 900,
      text: "second",
      clientKey: randomUUID(),
    });
    const segments = await sql<{ text: string }[]>`
      SELECT text FROM transcript_segments
      WHERE session_id = ${clientId}::uuid ORDER BY start_ms
    `;
    expect(segments.map((row) => row.text)).toEqual(["hello", "second"]);
    await expect(
      data.insertTranscriptSegment(USER_B, clientId, {
        startMs: 0,
        endMs: 1,
        text: "no",
        clientKey: randomUUID(),
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("claims transcriptions before DeepSeek, replays empty and non-empty results and handles busy/stale claims", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const fetchMock = vi.fn(async (url: string | URL) => {
      const href = String(url);
      if (href.endsWith("/v1/tools/asr"))
        return Response.json({ text: "Hello there", duration_ms: 1200 });
      throw new Error(`unexpected fetch ${href}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { transcribeSpeechForUser } = await import("@/lib/ai.server");
      const sessionId = await data.createSessionRecord(USER_A, {
        title: "Transcribe",
        brief: "",
        language: "en",
        surface: null,
      });
      const key = randomUUID();
      const audio = new Blob(["wav"], { type: "audio/wav" });
      const first = await transcribeSpeechForUser(USER_A, {
        sessionId,
        startMs: 100,
        endMs: 900,
        audio,
        clientKey: key,
      });
      expect(first).toEqual({ ok: true, text: "Hello there" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sessionAfterFirst = await data.getSession(USER_A, sessionId);

      const replay = await transcribeSpeechForUser(USER_A, {
        sessionId,
        startMs: 100,
        endMs: 900,
        audio,
        clientKey: key,
      });
      expect(replay).toEqual({ ok: true, text: "Hello there" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const sessionAfterReplay = await data.getSession(USER_A, sessionId);
      expect(sessionAfterReplay?.ai_speech_ms).toBe(sessionAfterFirst?.ai_speech_ms);
      expect(sessionAfterReplay?.ai_cost_usd).toBeCloseTo(sessionAfterFirst?.ai_cost_usd ?? 0, 6);
      const sql = await getSql();
      const segments =
        await sql`SELECT id FROM transcript_segments WHERE session_id = ${sessionId}::uuid`;
      expect(segments).toHaveLength(1);

      // An empty transcript is still remembered as done and replayed without another call.
      fetchMock.mockResolvedValueOnce(Response.json({ text: "", duration_ms: 200 }));
      const emptyKey = randomUUID();
      expect(
        await transcribeSpeechForUser(USER_A, {
          sessionId,
          startMs: 1000,
          endMs: 1100,
          audio,
          clientKey: emptyKey,
        }),
      ).toEqual({ ok: true, text: "" });
      expect(
        await transcribeSpeechForUser(USER_A, {
          sessionId,
          startMs: 1000,
          endMs: 1100,
          audio,
          clientKey: emptyKey,
        }),
      ).toEqual({ ok: true, text: "" });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Another user or a missing session is a 404 before DeepSeek is called.
      await expect(
        transcribeSpeechForUser(USER_B, {
          sessionId,
          startMs: 0,
          endMs: 10,
          audio,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        transcribeSpeechForUser(USER_A, {
          sessionId: randomUUID(),
          startMs: 0,
          endMs: 10,
          audio,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // A failed DeepSeek call releases the claim so the same key can be retried.
      fetchMock.mockResolvedValueOnce(new Response("balance", { status: 402 }));
      const retryKey = randomUUID();
      const failed = await transcribeSpeechForUser(USER_A, {
        sessionId,
        startMs: 2000,
        endMs: 2100,
        audio,
        clientKey: retryKey,
      });
      expect(failed).toEqual({ ok: false, problem: "balance" });
      expect(
        (
          await sql`SELECT id FROM ai_requests WHERE session_id = ${sessionId}::uuid AND client_key = ${retryKey}::uuid`
        ).length,
      ).toBe(0);
      fetchMock.mockResolvedValueOnce(Response.json({ text: "After retry", duration_ms: 800 }));
      expect(
        await transcribeSpeechForUser(USER_A, {
          sessionId,
          startMs: 2000,
          endMs: 2100,
          audio,
          clientKey: retryKey,
        }),
      ).toEqual({ ok: true, text: "After retry" });

      // A fresh running claim is busy; a stale one (>15 min) is reclaimed.
      const busyKey = randomUUID();
      await sql`
        INSERT INTO ai_requests (session_id, client_key, kind, status, started_at)
        VALUES (${sessionId}::uuid, ${busyKey}::uuid, 'transcribe', 'running', now())
      `;
      const callsBeforeBusy = fetchMock.mock.calls.length;
      expect(
        await transcribeSpeechForUser(USER_A, {
          sessionId,
          startMs: 3000,
          endMs: 3100,
          audio,
          clientKey: busyKey,
        }),
      ).toEqual({ ok: false, problem: "busy" });
      expect(fetchMock).toHaveBeenCalledTimes(callsBeforeBusy);

      await sql`
        UPDATE ai_requests SET started_at = now() - interval '16 minutes'
        WHERE session_id = ${sessionId}::uuid AND client_key = ${busyKey}::uuid
      `;
      const gated = deferred<Response>();
      fetchMock.mockImplementationOnce(() => gated.promise);
      const reclaimed = transcribeSpeechForUser(USER_A, {
        sessionId,
        startMs: 3000,
        endMs: 3100,
        audio,
        clientKey: busyKey,
      });
      await waitFor(() => fetchMock.mock.calls.length >= callsBeforeBusy + 1);
      gated.resolve(Response.json({ text: "Reclaimed", duration_ms: 500 }));
      expect(await reclaimed).toEqual({ ok: true, text: "Reclaimed" });
    } finally {
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("replays checks without duplicate cost, returns busy for concurrent claims, stores deterministic screenshots and rolls back failed mutations", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const sql = await getSql();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let analysis: unknown = {
      findings: [
        {
          title: "Broken button",
          description: "does nothing",
          type: "functional",
          severity: "high",
          confidence: 0.9,
          region: null,
          question: "Is it broken?",
          same_as: null,
        },
      ],
      answers: [],
    };
    const gate = { current: null as ReturnType<typeof deferred<Response>> | null };
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (!href.endsWith("/chat/completions")) throw new Error(`unexpected fetch ${href}`);
      if (gate.current) {
        const pending = gate.current;
        gate.current = null;
        return pending.promise;
      }
      const system = systemOf(init);
      if (system === ANALYST_PROMPT) return chatReply(analysis);
      if (system === SAME_PROMPT) return chatReply({ same_as: "I1" });
      if (system === SUMMARY_PROMPT) return chatReply({ summary: "Summary text", merge: [] });
      throw new Error("unexpected prompt");
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { checkMomentForUser } = await import("@/lib/ai.server");
      const sessionId = await data.createSessionRecord(USER_A, {
        title: "Check idempotency",
        brief: "",
        language: "en",
        surface: null,
      });
      const key = randomUUID();
      const full = new Blob(["jpeg"], { type: "image/jpeg" });
      const first = await checkMomentForUser(USER_A, {
        sessionId,
        trigger: "picture",
        atMs: 1000,
        full,
        crop: null,
        cropRegion: null,
        clientKey: key,
      });
      expect(first).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const afterFirst = await data.getSession(USER_A, sessionId);
      expect(afterFirst?.ai_checks).toBe(1);
      const bundle = await data.getSessionBundle(USER_A, sessionId);
      expect(bundle?.issues).toHaveLength(1);
      const screenshotPath = `${sessionId}/shots/${key}.jpg`;
      expect(bundle?.issues[0]?.screenshot_path).toBe(screenshotPath);
      await expect(access(join(recordings, screenshotPath))).resolves.toBeUndefined();
      const issueCount = bundle?.issues.length ?? 0;

      const replay = await checkMomentForUser(USER_A, {
        sessionId,
        trigger: "picture",
        atMs: 1000,
        full,
        crop: null,
        cropRegion: null,
        clientKey: key,
      });
      expect(replay).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await data.getSession(USER_A, sessionId))?.ai_checks).toBe(1);
      expect((await data.getSessionBundle(USER_A, sessionId))?.issues).toHaveLength(issueCount);

      // Busy while a fresh claim for the same key is running.
      const busyKey = randomUUID();
      const pendingCheck = deferred<Response>();
      gate.current = pendingCheck;
      const running = checkMomentForUser(USER_A, {
        sessionId,
        trigger: "picture",
        atMs: 2000,
        full,
        crop: null,
        cropRegion: null,
        clientKey: busyKey,
      });
      await waitFor(() => gate.current === null && fetchMock.mock.calls.length === 2);
      const callsWhileBusy = fetchMock.mock.calls.length;
      expect(
        await checkMomentForUser(USER_A, {
          sessionId,
          trigger: "picture",
          atMs: 2000,
          full,
          crop: null,
          cropRegion: null,
          clientKey: busyKey,
        }),
      ).toEqual({ ok: false, problem: "busy" });
      expect(fetchMock).toHaveBeenCalledTimes(callsWhileBusy);
      pendingCheck.resolve(chatReply({ findings: [], answers: [] }));
      expect(await running).toEqual({ ok: true });

      // Non-owner and missing session are 404 before DeepSeek.
      await expect(
        checkMomentForUser(USER_B, {
          sessionId,
          trigger: "picture",
          atMs: 3000,
          full,
          crop: null,
          cropRegion: null,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
      await expect(
        checkMomentForUser(USER_A, {
          sessionId: randomUUID(),
          trigger: "picture",
          atMs: 3000,
          full,
          crop: null,
          cropRegion: null,
          clientKey: randomUUID(),
        }),
      ).rejects.toMatchObject({ statusCode: 404 });

      // Rollback: an earlier finding in the same transaction disappears when a
      // later confirmation's invalid question candidate throws.
      const rollbackSession = await data.createSessionRecord(USER_A, {
        title: "Rollback check",
        brief: "",
        language: "en",
        surface: null,
      });
      const questionRows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
        VALUES (${rollbackSession}::uuid, 'Broken dialog?',
          ${sql.json({ title: "", source: "speech" })}, 500, NULL, NULL)
        RETURNING id
      `;
      const rollbackQuestion = questionRows[0]!.id;
      const rollbackKey = randomUUID();
      analysis = {
        findings: [
          {
            title: "Should roll back",
            description: "first finding in the transaction",
            type: "functional",
            severity: "medium",
            confidence: 0.9,
            region: null,
            question: "",
            same_as: null,
          },
          {
            title: "Broken dialog",
            description: "confirms the bad question",
            type: "functional",
            severity: "high",
            confidence: 0.9,
            region: null,
            question: "",
            same_as: "Q1",
          },
        ],
        answers: [],
      };
      const failed = await checkMomentForUser(USER_A, {
        sessionId: rollbackSession,
        trigger: "picture",
        atMs: 500,
        full,
        crop: null,
        cropRegion: null,
        clientKey: rollbackKey,
      });
      expect(failed).toEqual({
        ok: false,
        problem: "permanent",
        detail: "This check has invalid data and could not be saved.",
      });
      expect((await data.getSessionBundle(USER_A, rollbackSession))?.issues).toHaveLength(0);
      const stillOpen = await sql<{ status: string; answer: string; issue_id: string | null }[]>`
        SELECT status, answer, issue_id FROM questions WHERE id = ${rollbackQuestion}::uuid
      `;
      expect(stillOpen[0]).toEqual({ status: "open", answer: "", issue_id: null });
      expect(
        (
          await sql`SELECT id FROM ai_requests WHERE session_id = ${rollbackSession}::uuid AND client_key = ${rollbackKey}::uuid`
        ).length,
      ).toBe(0);

      // After fixing the question, the same key retries and succeeds.
      await sql`
        UPDATE questions SET candidate = ${sql.json({
          title: "Broken dialog",
          description: "",
          type: "functional",
          severity: "high",
          confidence: 0.5,
          source: "speech",
          quote: "q",
        })}
        WHERE id = ${rollbackQuestion}::uuid
      `;
      const retried = await checkMomentForUser(USER_A, {
        sessionId: rollbackSession,
        trigger: "picture",
        atMs: 500,
        full,
        crop: null,
        cropRegion: null,
        clientKey: rollbackKey,
      });
      expect(retried).toEqual({ ok: true });
      const fixed = await data.getSessionBundle(USER_A, rollbackSession);
      expect(fixed?.questions.find((q) => q.id === rollbackQuestion)?.status).toBe("yes");
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("serializes concurrent question answers, returns canonical replays and rolls back failures", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const sql = await getSql();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const gate = deferred<Response>();
    let sameCalls = 0;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (!href.endsWith("/chat/completions")) throw new Error(`unexpected fetch ${href}`);
      if (systemOf(init) !== SAME_PROMPT) throw new Error("unexpected prompt");
      sameCalls++;
      return gate.promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { answerQuestionForUser } = await import("@/lib/ai.server");
      const sessionId = await data.createSessionRecord(USER_A, {
        title: "Answer concurrency",
        brief: "",
        language: "en",
        surface: null,
      });
      const existing = await data.createIssueRecord(USER_A, {
        sessionId,
        title: "Broken button",
        description: "details",
        source: "picture",
        severity: "high",
        type: "functional",
        atMs: 100,
      });
      const insertQuestion = async (candidate: unknown, title = "Is this broken?") => {
        const rows = await sql<{ id: string }[]>`
          INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
          VALUES (${sessionId}::uuid, ${title}, ${sql.json(candidate as never)}, 100, NULL, NULL)
          RETURNING id
        `;
        return rows[0]!.id;
      };
      const validCandidate = {
        title: "Broken button",
        description: "details",
        type: "functional",
        severity: "high",
        confidence: 0.5,
        source: "picture",
        quote: "q",
      };
      const questionId = await insertQuestion(validCandidate);

      const first = answerQuestionForUser(USER_A, questionId, "yes");
      const second = answerQuestionForUser(USER_A, questionId, "yes");
      await waitFor(() => sameCalls === 1);
      gate.resolve(chatReply({ same_as: "I1" }));
      const [one, two] = await Promise.all([first, second]);
      expect(sameCalls).toBe(1);
      expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
      expect(one).toMatchObject({ questionId, status: "yes", issueId: existing.id });
      expect(two).toMatchObject({ questionId, status: "yes", issueId: existing.id });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const stored = await sql<{ status: string; issue_id: string | null }[]>`
        SELECT status, issue_id FROM questions WHERE id = ${questionId}::uuid
      `;
      expect(stored[0]).toEqual({ status: "yes", issue_id: existing.id });
      const sightings = await sql`
        SELECT id FROM issue_sightings WHERE issue_id = ${existing.id}::uuid
      `;
      expect(sightings).toHaveLength(1);

      // Replaying a different verdict does not overwrite the stored answer.
      const replay = await answerQuestionForUser(USER_A, questionId, "no");
      expect(replay).toEqual({
        questionId,
        status: "yes",
        issueId: existing.id,
        replayed: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // A missing question or another user's question is 404.
      await expect(answerQuestionForUser(USER_A, randomUUID(), "yes")).rejects.toMatchObject({
        statusCode: 404,
      });
      const otherQuestion = await insertQuestion(validCandidate);
      await expect(answerQuestionForUser(USER_B, otherQuestion, "yes")).rejects.toMatchObject({
        statusCode: 404,
      });

      // A failure inside the answer transaction rolls the claim back to open,
      // and the same question can be answered again after its candidate is fixed.
      const badQuestion = await insertQuestion({ title: "" });
      await expect(answerQuestionForUser(USER_A, badQuestion, "yes")).rejects.toThrow();
      const open = await sql<{ status: string; answer: string; issue_id: string | null }[]>`
        SELECT status, answer, issue_id FROM questions WHERE id = ${badQuestion}::uuid
      `;
      expect(open[0]).toEqual({ status: "open", answer: "", issue_id: null });
      const badIssues = await sql`
        SELECT id FROM issues WHERE session_id = ${sessionId}::uuid AND title = ''
      `;
      expect(badIssues).toHaveLength(0);

      await sql`
        UPDATE questions SET candidate = ${sql.json(validCandidate as never)}
        WHERE id = ${badQuestion}::uuid
      `;
      const fixed = await answerQuestionForUser(USER_A, badQuestion, "no");
      expect(fixed).toEqual({
        questionId: badQuestion,
        status: "no",
        issueId: null,
        replayed: false,
      });
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("records AI usage on the transaction connection so five concurrent answers cannot deadlock the pool", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const sql = await getSql();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let sameCalls = 0;
    const gate = deferred<void>();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (!href.endsWith("/chat/completions")) throw new Error(`unexpected fetch ${href}`);
      if (systemOf(init) !== SAME_PROMPT) throw new Error("unexpected prompt");
      sameCalls++;
      if (sameCalls === 5) gate.resolve();
      await gate.promise;
      return chatReply({ same_as: "I1" });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { answerQuestionForUser } = await import("@/lib/ai.server");
      const validCandidate = {
        title: "Broken button",
        description: "details",
        type: "functional",
        severity: "high",
        confidence: 0.5,
        source: "picture",
        quote: "q",
      };
      const cases: { sessionId: string; issueId: string; questionId: string }[] = [];
      for (let index = 0; index < 5; index++) {
        const sessionId = await data.createSessionRecord(USER_A, {
          title: `Pool concurrency ${index}`,
          brief: "",
          language: "en",
          surface: null,
        });
        const issue = await data.createIssueRecord(USER_A, {
          sessionId,
          title: "Broken button",
          description: "details",
          source: "picture",
          severity: "high",
          type: "functional",
          atMs: 100,
        });
        const rows = await sql<{ id: string }[]>`
          INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
          VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(validCandidate as never)}, 100, NULL, NULL)
          RETURNING id
        `;
        cases.push({ sessionId, issueId: issue.id, questionId: rows[0]!.id });
      }

      const pending = cases.map((entry) => answerQuestionForUser(USER_A, entry.questionId, "yes"));
      await waitFor(() => sameCalls === 5, 3000);
      gate.resolve();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const results = await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("deadlocked: concurrent answers did not finish")),
            6000,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      expect(results).toHaveLength(5);
      for (let index = 0; index < cases.length; index++) {
        const entry = cases[index]!;
        expect(results[index]).toMatchObject({
          questionId: entry.questionId,
          status: "yes",
          issueId: entry.issueId,
          replayed: false,
        });
        const session = await data.getSession(USER_A, entry.sessionId);
        expect(session?.ai_checks).toBe(1);
        expect(session?.ai_cost_usd ?? 0).toBeGreaterThan(0);
      }
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("rolls back AI usage with the answer transaction when a later step fails", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const sql = await getSql();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const validCandidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    let deleted = false;
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (!String(url).endsWith("/chat/completions")) throw new Error("unexpected fetch");
      if (systemOf(init) !== SAME_PROMPT) throw new Error("unexpected prompt");
      if (!deleted) {
        deleted = true;
        // Delete the matched issue after the transaction read it but before it writes a sighting.
        await sql`DELETE FROM issues WHERE session_id = ${sessionId}::uuid`;
      }
      return chatReply({ same_as: "I1" });
    });
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Usage rollback",
      brief: "",
      language: "en",
      surface: null,
    });
    await data.createIssueRecord(USER_A, {
      sessionId,
      title: "Broken button",
      description: "details",
      source: "picture",
      severity: "high",
      type: "functional",
      atMs: 100,
    });
    const rows = await sql<{ id: string }[]>`
      INSERT INTO questions (session_id, question, candidate, at_ms, region, screenshot_path)
      VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(validCandidate as never)}, 100, NULL, NULL)
      RETURNING id
    `;
    const questionId = rows[0]!.id;
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { answerQuestionForUser } = await import("@/lib/ai.server");
      await expect(answerQuestionForUser(USER_A, questionId, "yes")).rejects.toThrow(
        /Issue not found/,
      );
      const session = await data.getSession(USER_A, sessionId);
      expect(session?.ai_checks).toBe(0);
      expect(session?.ai_cost_usd).toBe(0);
      const question = await sql<{ status: string; answer: string; issue_id: string | null }[]>`
        SELECT status, answer, issue_id FROM questions WHERE id = ${questionId}::uuid
      `;
      expect(question[0]).toEqual({ status: "open", answer: "", issue_id: null });
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("binds AI request complete/release to the claim token across stale takeovers", async () => {
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Claim token",
      brief: "",
      language: "en",
      surface: null,
    });
    const key = randomUUID();
    const first = await data.claimAiRequest(USER_A, sessionId, "summary", key);
    expect(first.state).toBe("claimed");
    if (first.state !== "claimed") throw new Error("expected first claim");
    await sql`
      UPDATE ai_requests SET started_at = now() - interval '16 minutes'
      WHERE session_id = ${sessionId}::uuid AND client_key = ${key}::uuid
    `;
    const second = await data.claimAiRequest(USER_A, sessionId, "summary", key);
    expect(second.state).toBe("claimed");
    if (second.state !== "claimed") throw new Error("expected stale takeover");
    expect(second.token).not.toBe(first.token);

    // The old worker cannot complete or release the newer worker's claim.
    await expect(
      data.completeAiRequest(USER_A, sessionId, "summary", key, { summary: "old" }, first.token),
    ).rejects.toThrow(/no longer running/);
    await data.releaseAiRequest(USER_A, sessionId, "summary", key, first.token);
    const stillRunning = await sql<{ status: string; claim_token: string }[]>`
      SELECT status, claim_token FROM ai_requests
      WHERE session_id = ${sessionId}::uuid AND client_key = ${key}::uuid
    `;
    expect(stillRunning).toHaveLength(1);
    expect(stillRunning[0]?.status).toBe("running");
    expect(stillRunning[0]?.claim_token).toBe(second.token);

    await data.completeAiRequest(
      USER_A,
      sessionId,
      "summary",
      key,
      { summary: "new" },
      second.token,
    );
    expect(await data.claimAiRequest(USER_A, sessionId, "summary", key)).toEqual({
      state: "done",
      result: { summary: "new" },
    });
  });

  it("replays summaries, serializes claims, rolls back merges/summary and releases failed claims", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const sql = await getSql();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let response: unknown = {
      summary: "All done",
      merge: [{ keep: "I1", drop: ["I2"] }],
    };
    const gate = { current: null as ReturnType<typeof deferred<Response>> | null };
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const href = String(url);
      if (!href.endsWith("/chat/completions")) throw new Error(`unexpected fetch ${href}`);
      if (systemOf(init) !== SUMMARY_PROMPT) throw new Error("unexpected prompt");
      if (gate.current) {
        const pending = gate.current;
        gate.current = null;
        return pending.promise;
      }
      return chatReply(response);
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { summariseForUser } = await import("@/lib/ai.server");
      const setupSession = async (title: string) => {
        const sessionId = await data.createSessionRecord(USER_A, {
          title,
          brief: "",
          language: "en",
          surface: null,
        });
        const first = await data.createIssueRecord(USER_A, {
          sessionId,
          title: "Broken button",
          source: "picture",
          atMs: 100,
        });
        const second = await data.createIssueRecord(USER_A, {
          sessionId,
          title: "Broken button again",
          source: "picture",
          atMs: 200,
        });
        return { sessionId, first, second };
      };

      const { sessionId, first, second } = await setupSession("Summary idempotency");
      const key = randomUUID();
      expect(await summariseForUser(USER_A, sessionId, key)).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const afterFirst = await data.getSession(USER_A, sessionId);
      expect(afterFirst?.summary).toBe("All done");
      expect(afterFirst?.ai_checks).toBe(1);
      const merged = await data.getSessionBundle(USER_A, sessionId);
      expect(merged?.issues.find((issue) => issue.id === second.id)?.status).toBe("merged");
      expect(merged?.issues.find((issue) => issue.id === first.id)?.status).toBe("open");

      const replay = await summariseForUser(USER_A, sessionId, key);
      expect(replay).toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((await data.getSession(USER_A, sessionId))?.ai_checks).toBe(1);

      // Busy while a fresh summary claim is running.
      const busySetup = await setupSession("Summary busy");
      const busyKey = randomUUID();
      const pendingSummary = deferred<Response>();
      gate.current = pendingSummary;
      const busyRun = summariseForUser(USER_A, busySetup.sessionId, busyKey);
      await waitFor(() => gate.current === null && fetchMock.mock.calls.length === 2);
      expect(await summariseForUser(USER_A, busySetup.sessionId, busyKey)).toEqual({
        ok: false,
        problem: "busy",
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      pendingSummary.resolve(chatReply({ summary: "Busy run", merge: [] }));
      expect(await busyRun).toEqual({ ok: true });

      // A failed DeepSeek call releases the claim so the same key can be retried.
      response = "bad";
      fetchMock.mockResolvedValueOnce(new Response("balance", { status: 402 }));
      const failedKey = randomUUID();
      expect(await summariseForUser(USER_A, busySetup.sessionId, failedKey)).toEqual({
        ok: false,
        problem: "balance",
      });
      expect(
        (
          await sql`SELECT id FROM ai_requests WHERE session_id = ${busySetup.sessionId}::uuid AND client_key = ${failedKey}::uuid`
        ).length,
      ).toBe(0);
      response = { summary: "After retry", merge: [] };
      expect(await summariseForUser(USER_A, busySetup.sessionId, failedKey)).toEqual({ ok: true });
      expect((await data.getSession(USER_A, busySetup.sessionId))?.summary).toBe("After retry");

      // Non-owner and missing session are 404 before DeepSeek.
      const callsBefore404 = fetchMock.mock.calls.length;
      await expect(summariseForUser(USER_B, sessionId, randomUUID())).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(summariseForUser(USER_A, randomUUID(), randomUUID())).rejects.toMatchObject({
        statusCode: 404,
      });
      expect(fetchMock.mock.calls.length).toBe(callsBefore404);

      // A forced failure while writing the summary rolls back the merge and mark-done.
      await sql`
        CREATE OR REPLACE FUNCTION snag_it_fail_summary() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.summary = 'Force rollback' THEN
            RAISE EXCEPTION 'forced summary failure';
          END IF;
          RETURN NEW;
        END;
        $$
      `;
      await sql`DROP TRIGGER IF EXISTS snag_it_fail_summary ON sessions`;
      await sql`
        CREATE TRIGGER snag_it_fail_summary BEFORE UPDATE ON sessions
        FOR EACH ROW EXECUTE FUNCTION snag_it_fail_summary()
      `;
      try {
        const rollbackSetup = await setupSession("Summary rollback");
        const rollbackKey = randomUUID();
        response = {
          summary: "Force rollback",
          merge: [{ keep: "I1", drop: ["I2"] }],
        };
        expect(await summariseForUser(USER_A, rollbackSetup.sessionId, rollbackKey)).toEqual({
          ok: false,
          problem: "permanent",
          detail: "The summary could not be saved.",
        });
        expect((await data.getSession(USER_A, rollbackSetup.sessionId))?.summary).toBeNull();
        const afterRollback = await data.getSessionBundle(USER_A, rollbackSetup.sessionId);
        expect(afterRollback?.issues.every((issue) => issue.status === "open")).toBe(true);
        expect(
          (
            await sql`SELECT id FROM ai_requests WHERE session_id = ${rollbackSetup.sessionId}::uuid AND client_key = ${rollbackKey}::uuid`
          ).length,
        ).toBe(0);
        response = { summary: "Recovered summary", merge: [] };
        expect(await summariseForUser(USER_A, rollbackSetup.sessionId, rollbackKey)).toEqual({
          ok: true,
        });
        expect((await data.getSession(USER_A, rollbackSetup.sessionId))?.summary).toBe(
          "Recovered summary",
        );
      } finally {
        await sql`DROP TRIGGER IF EXISTS snag_it_fail_summary ON sessions`;
        await sql`DROP FUNCTION IF EXISTS snag_it_fail_summary()`;
      }
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("reverses and reapplies voice answers without duplicating issues", async () => {
    const { answerVoiceQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Voice revisions",
      brief: "",
      language: "en",
      surface: null,
    });
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    const insertQuestion = async () => {
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      return rows[0]!.id;
    };
    const questionId = await insertQuestion();
    const questions = async () => (await data.getSessionBundle(USER_A, sessionId))!.questions;
    const issues = async () => (await data.getSessionBundle(USER_A, sessionId))!.issues;

    expect(await answerVoiceQuestion(USER_A, questionId, "yes")).toEqual({
      outcome: "answered",
      verdict: "yes",
    });
    const firstQuestion = (await questions())[0]!;
    expect(firstQuestion).toMatchObject({
      status: "yes",
      answered_by: "voice",
      issue_created: true,
    });
    expect(firstQuestion.issue_id).toBeTruthy();
    const firstIssueId = firstQuestion.issue_id!;
    expect(await issues()).toHaveLength(1);

    expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
      outcome: "revised",
      verdict: "no",
    });
    expect(await issues()).toHaveLength(0);
    expect((await questions())[0]).toMatchObject({
      status: "no",
      answered_by: "voice",
      issue_id: null,
      issue_created: false,
    });

    expect(await answerVoiceQuestion(USER_A, questionId, "yes")).toEqual({
      outcome: "revised",
      verdict: "yes",
    });
    const secondQuestion = (await questions())[0]!;
    expect(secondQuestion.issue_id).toBeTruthy();
    expect(secondQuestion.issue_id).not.toBe(firstIssueId);
    expect(secondQuestion.issue_created).toBe(true);
    expect(await issues()).toHaveLength(1);

    expect(await answerVoiceQuestion(USER_A, questionId, "yes")).toEqual({
      outcome: "unchanged",
      verdict: "yes",
    });
    expect(await issues()).toHaveLength(1);

    expect(await answerVoiceQuestion(USER_A, questionId, "skipped")).toEqual({
      outcome: "revised",
      verdict: "skipped",
    });
    expect(await issues()).toHaveLength(0);
    expect((await questions())[0]).toMatchObject({
      status: "skipped",
      answered_by: "voice",
      issue_id: null,
      issue_created: false,
    });
    expect(await answerVoiceQuestion(USER_A, questionId, "skipped")).toEqual({
      outcome: "unchanged",
      verdict: "skipped",
    });

    const skipQuestion = await insertQuestion();
    expect(await answerVoiceQuestion(USER_A, skipQuestion, "skipped")).toEqual({
      outcome: "answered",
      verdict: "skipped",
    });
    expect((await questions()).find((item) => item.id === skipQuestion)).toMatchObject({
      status: "skipped",
      answered_by: "voice",
    });
  });

  it("removes only the voice answer's sighting when attached to an existing issue", async () => {
    process.env["DEEPSEEK_API_KEY"] = "integration-test-key";
    const fetchMock = vi.fn(async () =>
      Response.json({
        choices: [
          { message: { content: JSON.stringify({ same_as: "I1" }) }, finish_reason: "stop" },
        ],
        usage: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 10, completion_tokens: 5 },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { answerVoiceQuestion } = await import("@/lib/ai.server");
      const sql = await getSql();
      const sessionId = await data.createSessionRecord(USER_A, {
        title: "Voice attach revision",
        brief: "",
        language: "en",
        surface: null,
      });
      const existing = await data.createIssueRecord(USER_A, {
        sessionId,
        title: "Broken button",
        description: "details",
        source: "picture",
        severity: "high",
        type: "functional",
        atMs: 100,
      });
      await data.addSightingRecords(USER_A, [
        {
          sessionId,
          issueId: existing.id,
          source: "picture",
          atMs: 50,
          note: "kept sighting",
        },
      ]);
      const candidate = {
        title: "Broken button",
        description: "details",
        type: "functional",
        severity: "high",
        confidence: 0.5,
        source: "picture",
        quote: "q",
      };
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      const questionId = rows[0]!.id;

      expect(await answerVoiceQuestion(USER_A, questionId, "yes")).toEqual({
        outcome: "answered",
        verdict: "yes",
      });
      const questionAfterYes = await sql<
        { issue_id: string | null; issue_created: boolean; answered_by: string }[]
      >`SELECT issue_id, issue_created, answered_by FROM questions WHERE id = ${questionId}::uuid`;
      expect(questionAfterYes[0]).toEqual({
        issue_id: existing.id,
        issue_created: false,
        answered_by: "voice",
      });
      const questionSightings = async () =>
        (
          await sql<{ count: number }[]>`
            SELECT count(*)::int AS count FROM issue_sightings
            WHERE question_id = ${questionId}::uuid
          `
        )[0]!.count;
      const issueSightings = async () =>
        (
          await sql<{ count: number }[]>`
            SELECT count(*)::int AS count FROM issue_sightings
            WHERE issue_id = ${existing.id}::uuid
          `
        )[0]!.count;
      expect(await questionSightings()).toBe(1);
      expect(await issueSightings()).toBe(2);

      expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
        outcome: "revised",
        verdict: "no",
      });
      expect(await questionSightings()).toBe(0);
      expect(await issueSightings()).toBe(1);
      const bundle = await data.getSessionBundle(USER_A, sessionId);
      expect(bundle?.issues.find((issue) => issue.id === existing.id)?.status).toBe("open");
      expect(bundle?.questions[0]).toMatchObject({
        status: "no",
        issue_id: null,
        answered_by: "voice",
      });
    } finally {
      vi.unstubAllGlobals();
      delete process.env["DEEPSEEK_API_KEY"];
    }
  });

  it("does not let voice revise button or AI answers and scopes revisions to the owner", async () => {
    const { answerVoiceQuestion, settleQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Protected answers",
      brief: "",
      language: "en",
      surface: null,
    });
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    const insertQuestion = async () => {
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      return rows[0]!.id;
    };
    const question = async (id: string) => {
      const rows = await sql<
        { status: string; answered_by: string; issue_id: string | null }[]
      >`SELECT status, answered_by, issue_id FROM questions WHERE id = ${id}::uuid`;
      return rows[0]!;
    };

    const buttonQuestion = await insertQuestion();
    const buttonIssue = await settleQuestion(USER_A, buttonQuestion, "yes");
    expect(buttonIssue).toBeTruthy();
    expect(await answerVoiceQuestion(USER_A, buttonQuestion, "no")).toEqual({
      outcome: "already-answered",
      verdict: "yes",
    });
    expect(await question(buttonQuestion)).toEqual({
      status: "yes",
      answered_by: "user",
      issue_id: buttonIssue,
    });

    const aiQuestion = await insertQuestion();
    await settleQuestion(USER_A, aiQuestion, "no", { answeredBy: "ai" });
    expect(await answerVoiceQuestion(USER_A, aiQuestion, "yes")).toEqual({
      outcome: "already-answered",
      verdict: "no",
    });
    expect(await question(aiQuestion)).toMatchObject({
      status: "no",
      answered_by: "ai",
    });

    const voiceQuestion = await insertQuestion();
    await answerVoiceQuestion(USER_A, voiceQuestion, "no");
    expect(await answerVoiceQuestion(USER_B, voiceQuestion, "yes")).toEqual({
      outcome: "already-answered",
      verdict: "yes",
    });
    expect(await data.claimVoiceAnswer(USER_B, voiceQuestion, "yes")).toEqual({
      outcome: "already-answered",
      status: null,
    });
    expect(await question(voiceQuestion)).toMatchObject({
      status: "no",
      answered_by: "voice",
    });
  });

  it("keeps a created issue as dismissed when any export exists", async () => {
    const { answerVoiceQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    for (const status of ["sending", "sent", "failed"] as const) {
      const sessionId = await data.createSessionRecord(USER_A, {
        title: `Voice ${status} export`,
        brief: "",
        language: "en",
        surface: null,
      });
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      const questionId = rows[0]!.id;
      await answerVoiceQuestion(USER_A, questionId, "yes");
      const bundle = await data.getSessionBundle(USER_A, sessionId);
      const issueId = bundle!.questions[0]!.issue_id!;
      const claim = await data.claimIssueExport(USER_A, issueId, "github", "me/app", "me/app");
      if (status === "sent") {
        await data.markIssueExportSent(USER_A, claim.row!.id, {
          ref: "#1",
          url: "https://example.com/1",
        });
      } else if (status === "failed") {
        await data.markIssueExportFailed(USER_A, claim.row!.id, "boom");
      }

      expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
        outcome: "revised",
        verdict: "no",
      });
      const after = await data.getSessionBundle(USER_A, sessionId);
      expect(after?.issues.find((issue) => issue.id === issueId)?.status).toBe("dismissed");
      expect(after?.questions[0]).toMatchObject({
        status: "no",
        answered_by: "voice",
        issue_id: null,
      });
    }
  });

  it("dismisses a created issue that another question also links to", async () => {
    const { answerVoiceQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Voice linked question",
      brief: "",
      language: "en",
      surface: null,
    });
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    const insertQuestion = async () => {
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      return rows[0]!.id;
    };
    const questionId = await insertQuestion();
    const otherQuestion = await insertQuestion();
    await answerVoiceQuestion(USER_A, questionId, "yes");
    const created = await data.getSessionBundle(USER_A, sessionId);
    const issueId = created!.questions.find((q) => q.id === questionId)!.issue_id!;
    await data.linkQuestionToIssue(USER_A, otherQuestion, issueId);

    expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
      outcome: "revised",
      verdict: "no",
    });
    const after = await data.getSessionBundle(USER_A, sessionId);
    expect(after?.issues.find((issue) => issue.id === issueId)?.status).toBe("dismissed");
    expect(after?.questions.find((q) => q.id === questionId)).toMatchObject({
      status: "no",
      answered_by: "voice",
      issue_id: null,
    });
    expect(after?.questions.find((q) => q.id === otherQuestion)?.issue_id).toBe(issueId);
  });

  it.each([
    ["yes", "no", ["answered", "revised"], "no"],
    ["no", "yes", ["answered", "revised"], "yes"],
  ] as const)(
    "serializes concurrent %s/%s voice answers on one question",
    async (first, second, outcomes, finalVerdict) => {
      const { answerVoiceQuestion } = await import("@/lib/ai.server");
      const sql = await getSql();
      const sessionId = await data.createSessionRecord(USER_A, {
        title: `Concurrent ${first} then ${second}`,
        brief: "",
        language: "en",
        surface: null,
      });
      const candidate = {
        title: "Broken button",
        description: "details",
        type: "functional",
        severity: "high",
        confidence: 0.5,
        source: "picture",
        quote: "q",
      };
      const rows = await sql<{ id: string }[]>`
        INSERT INTO questions (session_id, question, candidate, at_ms)
        VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
        RETURNING id
      `;
      const questionId = rows[0]!.id;

      const results = await Promise.all([
        answerVoiceQuestion(USER_A, questionId, first),
        answerVoiceQuestion(USER_A, questionId, second),
      ]);

      expect(results.map((result) => result.outcome)).toEqual(outcomes);
      const bundle = await data.getSessionBundle(USER_A, sessionId);
      const answered = bundle!.questions.find((q) => q.id === questionId)!;
      expect(answered).toMatchObject({
        status: finalVerdict,
        answered_by: "voice",
        issue_created: finalVerdict === "yes",
      });
      if (finalVerdict === "yes") {
        expect(bundle!.issues).toHaveLength(1);
        expect(answered.issue_id).toBe(bundle!.issues[0]!.id);
      } else {
        expect(bundle!.issues).toHaveLength(0);
        expect(answered.issue_id).toBeNull();
      }
    },
  );

  it("cleans a merged voice-created tombstone and its sighting on the kept issue", async () => {
    const { answerVoiceQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Voice merged into existing",
      brief: "",
      language: "en",
      surface: null,
    });
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    const rows = await sql<{ id: string }[]>`
      INSERT INTO questions (session_id, question, candidate, at_ms)
      VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
      RETURNING id
    `;
    const questionId = rows[0]!.id;
    await answerVoiceQuestion(USER_A, questionId, "yes");
    const first = await data.getSessionBundle(USER_A, sessionId);
    const createdId = first!.questions.find((q) => q.id === questionId)!.issue_id!;
    const existing = await data.createIssueRecord(USER_A, {
      sessionId,
      title: "Kept issue",
      description: "existing",
      source: "picture",
      severity: "high",
      type: "functional",
      atMs: 200,
    });
    await data.mergeIssueRecords(USER_A, existing.id, [createdId]);
    const merged = await data.getSessionBundle(USER_A, sessionId);
    expect(merged?.issues.find((issue) => issue.id === existing.id)?.sightings).toHaveLength(1);

    expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
      outcome: "revised",
      verdict: "no",
    });
    const after = await data.getSessionBundle(USER_A, sessionId);
    expect(after?.issues.find((issue) => issue.id === createdId)).toBeUndefined();
    const kept = after?.issues.find((issue) => issue.id === existing.id);
    expect(kept?.status).toBe("open");
    expect(kept?.sightings).toHaveLength(0);
    expect(after?.questions.find((q) => q.id === questionId)).toMatchObject({
      status: "no",
      answered_by: "voice",
      issue_id: null,
      issue_created: false,
    });
    const remaining = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM issue_sightings
      WHERE question_id = ${questionId}::uuid
    `;
    expect(remaining[0]?.count).toBe(0);
  });

  it("dismisses a kept voice issue with merged children and preserves their history", async () => {
    const { answerVoiceQuestion } = await import("@/lib/ai.server");
    const sql = await getSql();
    const sessionId = await data.createSessionRecord(USER_A, {
      title: "Voice keep with child",
      brief: "",
      language: "en",
      surface: null,
    });
    const candidate = {
      title: "Broken button",
      description: "details",
      type: "functional",
      severity: "high",
      confidence: 0.5,
      source: "picture",
      quote: "q",
    };
    const rows = await sql<{ id: string }[]>`
      INSERT INTO questions (session_id, question, candidate, at_ms)
      VALUES (${sessionId}::uuid, 'Is this broken?', ${sql.json(candidate)}, 100)
      RETURNING id
    `;
    const questionId = rows[0]!.id;
    await answerVoiceQuestion(USER_A, questionId, "yes");
    const first = await data.getSessionBundle(USER_A, sessionId);
    const keepId = first!.questions.find((q) => q.id === questionId)!.issue_id!;
    const child = await data.createIssueRecord(USER_A, {
      sessionId,
      title: "Child issue",
      description: "child details",
      source: "picture",
      severity: "medium",
      type: "visual",
      atMs: 300,
    });
    await data.addSightingRecords(USER_A, [
      {
        sessionId,
        issueId: child.id,
        source: "picture",
        atMs: 50,
        note: "child history",
      },
    ]);
    await data.mergeIssueRecords(USER_A, keepId, [child.id]);

    expect(await answerVoiceQuestion(USER_A, questionId, "no")).toEqual({
      outcome: "revised",
      verdict: "no",
    });
    const after = await data.getSessionBundle(USER_A, sessionId);
    const keep = after?.issues.find((issue) => issue.id === keepId);
    expect(keep?.status).toBe("dismissed");
    const dropped = after?.issues.find((issue) => issue.id === child.id);
    expect(dropped).toMatchObject({ status: "merged", merged_into: keepId });
    expect(keep?.sightings.some((sighting) => sighting.note === "child history")).toBe(true);
    expect(after?.questions.find((q) => q.id === questionId)).toMatchObject({
      status: "no",
      answered_by: "voice",
      issue_id: null,
      issue_created: false,
    });
  });
});
