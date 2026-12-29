// @vitest-environment node
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import * as data from "@/lib/data.server";
import { closeDb, ensureSchema, getSql } from "@/lib/db.server";
import { handleFileApi, handleTusRequest } from "@/lib/files.server";
import { handleMcpRequest, MCP_TOOL_NAMES } from "@/lib/mcp.server";
import {
  authenticateMcpToken,
  createMcpTokenForUser,
  hashMcpToken,
  listMcpTokensForUser,
  revokeMcpTokenForUser,
} from "@/lib/mcp-tokens.server";
import { createSessionCookieForTest } from "./test-helpers";

const TEST_URL = process.env["TEST_DATABASE_URL"];
const run = TEST_URL ? describe : describe.skip;

const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const USER_A = `it-mcp-a-${suffix}`;
const USER_B = `it-mcp-b-${suffix}`;
const USER_LIMIT = `it-mcp-limit-${suffix}`;
const USER_CONCURRENT = `it-mcp-concurrent-${suffix}`;
const USERS = [USER_A, USER_B, USER_LIMIT, USER_CONCURRENT];

const ENV_KEYS = [
  "DATABASE_URL",
  "RECORDINGS_DIR",
  "SESSION_SECRET",
  "APP_URL",
  "DEEPSEEK_API_KEY",
  "APP_ENCRYPTION_KEY",
] as const;
const savedEnv = new Map<string, string | undefined>();
function saveTestEnv() {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
}
function restoreTestEnv() {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

const DEEPSEEK_SECRET = "it-deepseek-secret-key-9f8e7d6c5b4a";
const APP_ENCRYPTION_SECRET = "it-app-encryption-secret-0123456789abcdef0123456789abcdef";
const TRACKER_ENCRYPTED_FIXTURE = "v1.encrypted-tracker-key-fixture-DO-NOT-LEAK";
const APP_URL = "http://localhost:3000";

let recordings = "";
let sessionA1 = "";
let sessionA2 = "";
let sessionA3 = "";
let sessionB1 = "";
let issueA1 = "";
let issueA2 = "";
let issueB1 = "";
let tokenA = "";
let tokenB = "";
let expiredTokenA = "";
let revokedTokenA = "";
let clientA: Client;
let clientB: Client;
const recorded: string[] = [];

function record(text: string) {
  recorded.push(text);
}

function parseTextResult(result: {
  content?: unknown;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}) {
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((item): item is { type: "text"; text: string } => {
      return (
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      );
    })
    .map((item) => item.text)
    .join("\n");
  record(text);
  const data =
    result.structuredContent ??
    (() => {
      try {
        return JSON.parse(text) as Record<string, unknown>;
      } catch {
        return null;
      }
    })();
  return { text, isError: result.isError === true, data, content };
}

async function callTool(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  return parseTextResult(result as Parameters<typeof parseTextResult>[0]);
}

async function mcpRequest(
  init: RequestInit & { headers?: Record<string, string> } = {},
): Promise<Response> {
  const url = new URL(`${APP_URL}/mcp`);
  const response = await handleMcpRequest(new Request(url, init), url);
  record(await response.clone().text());
  return response;
}

async function connectClient(token: string): Promise<Client> {
  const client = new Client({ name: "snag-it", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${APP_URL}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

run("MCP server and tokens (TEST_DATABASE_URL)", () => {
  beforeAll(async () => {
    saveTestEnv();
    process.env["DATABASE_URL"] = TEST_URL;
    recordings = await mkdtemp(join(tmpdir(), "snag-mcp-it-recordings-"));
    process.env["RECORDINGS_DIR"] = recordings;
    process.env["SESSION_SECRET"] = "integration-session-secret-0123456789abcdef";
    process.env["APP_URL"] = APP_URL;
    process.env["DEEPSEEK_API_KEY"] = DEEPSEEK_SECRET;
    process.env["APP_ENCRYPTION_KEY"] = APP_ENCRYPTION_SECRET;
    await ensureSchema();
    const sql = await getSql();

    // Seed sessions with controlled timestamps/statuses.
    sessionA1 = await data.createSessionRecord(USER_A, {
      title: "Alpha checkout",
      brief: "checkout flow",
      language: "en",
      surface: "window",
    });
    sessionA2 = await data.createSessionRecord(USER_A, {
      title: "100% done",
      brief: "percent literal",
      language: "en",
      surface: null,
    });
    sessionA3 = await data.createSessionRecord(USER_A, {
      title: "Gamma processing",
      brief: "processing session",
      language: "en",
      surface: null,
    });
    sessionB1 = await data.createSessionRecord(USER_B, {
      title: "Alpha other person",
      brief: "secret brief for B",
      language: "en",
      surface: null,
    });
    await sql`
      UPDATE sessions SET
        title = 'Alpha checkout', brief = 'checkout flow',
        summary = 'Summary of the checkout session', status = 'ready',
        surface = 'window', language = 'en', duration_ms = 42000,
        ai_checks = 2, ai_input_tokens = 100, ai_output_tokens = 20,
        ai_speech_ms = 500, ai_cost_usd = 0.012345,
        created_at = now() - interval '2 hours', updated_at = now() - interval '2 hours'
      WHERE id = ${sessionA1}::uuid
    `;
    await sql`
      UPDATE sessions SET
        title = '100% done', brief = 'percent literal', status = 'recording',
        created_at = now() - interval '1 hour', updated_at = now() - interval '1 hour'
      WHERE id = ${sessionA2}::uuid
    `;
    await sql`
      UPDATE sessions SET
        title = 'Gamma processing', brief = 'processing session', status = 'processing',
        created_at = now(), updated_at = now()
      WHERE id = ${sessionA3}::uuid
    `;
    await sql`
      UPDATE sessions SET title = 'Alpha other person', brief = 'secret brief for B'
      WHERE id = ${sessionB1}::uuid
    `;

    issueA1 = (
      await data.createIssueRecord(USER_A, {
        sessionId: sessionA1,
        title: "Broken pay button",
        description: "clicked pay and nothing happened",
        steps: "1. Open checkout\n2. Click pay",
        expected: "Payment starts",
        actual: "Nothing happens",
        notes: "seen on desktop",
        type: "functional",
        severity: "high",
        source: "user",
        confidence: 0.9,
        atMs: 1200,
        quote: "it broke",
        region: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
        screenshotPath: `${sessionA1}/shots/a.png`,
      })
    ).id;
    issueA2 = (
      await data.createIssueRecord(USER_A, {
        sessionId: sessionA1,
        title: "Visual glitch",
        description: "layout jumps",
        type: "visual",
        severity: "low",
        source: "picture",
        atMs: 5000,
      })
    ).id;
    issueB1 = (
      await data.createIssueRecord(USER_B, {
        sessionId: sessionB1,
        title: "B private issue",
        description: "only B should see this",
        type: "content",
        severity: "critical",
        atMs: 100,
      })
    ).id;
    await data.addSightingRecords(USER_A, [
      {
        sessionId: sessionA1,
        issueId: issueA1,
        source: "speech",
        atMs: 1500,
        quote: "again",
        note: "said again",
      },
      {
        sessionId: sessionA1,
        issueId: issueA1,
        source: "picture",
        atMs: 2500,
        note: "seen again",
        screenshotPath: `${sessionA1}/shots/a.png`,
      },
      {
        sessionId: sessionA1,
        issueId: issueA2,
        source: "picture",
        atMs: 5100,
        note: "glitched",
      },
    ]);
    await data.addSightingRecords(USER_B, [
      { sessionId: sessionB1, issueId: issueB1, source: "user", atMs: 200 },
    ]);

    await sql`
      INSERT INTO questions (session_id, question, candidate, at_ms, status, answer, issue_id)
      VALUES
        (${sessionA1}::uuid, 'Is this a bug?', ${sql.json({ title: "Broken pay button" })}, 1200, 'open', '', ${issueA1}::uuid),
        (${sessionA1}::uuid, 'Duplicate?', ${sql.json({ title: "Visual glitch" })}, 5200, 'yes', 'same here', ${issueA2}::uuid),
        (${sessionB1}::uuid, 'B question?', ${sql.json({ title: "B" })}, 100, 'open', '', NULL)
    `;
    await sql`
      INSERT INTO markers (session_id, at_ms, note) VALUES
        (${sessionA1}::uuid, 1000, 'first marker'),
        (${sessionA1}::uuid, 4000, 'second marker'),
        (${sessionB1}::uuid, 50, 'B marker')
    `;
    await sql`
      INSERT INTO transcript_segments (session_id, start_ms, end_ms, text) VALUES
        (${sessionA1}::uuid, 0, 1000, 'Welcome to alpha checkout'),
        (${sessionA1}::uuid, 1000, 2000, 'Click the pay button'),
        (${sessionA1}::uuid, 2000, 3000, '100% broken now'),
        (${sessionB1}::uuid, 0, 500, 'B transcript secret')
    `;
    await sql`
      INSERT INTO media_files (session_id, track, kind, label, path, mime_type, size_bytes, duration_ms)
      VALUES
        (${sessionA1}::uuid, 'screen', 'video', 'Screen', ${`${sessionA1}/media/video.webm`}, 'video/webm', 11, 42000),
        (${sessionB1}::uuid, 'screen', 'video', 'B Screen', ${`${sessionB1}/media/video.webm`}, 'video/webm', 5, 100)
    `;
    await data.upsertTrackerConnection(USER_A, "github", "octocat", TRACKER_ENCRYPTED_FIXTURE);

    await mkdir(join(recordings, sessionA1, "shots"), { recursive: true });
    await mkdir(join(recordings, sessionA1, "media"), { recursive: true });
    await writeFile(join(recordings, sessionA1, "shots", "a.png"), "png-bytes");
    await writeFile(
      join(recordings, sessionA1, "shots", "big.png"),
      Buffer.alloc(4 * 1024 * 1024 + 1, 1),
    );
    await writeFile(join(recordings, sessionA1, "shots", "doc.pdf"), "pdf-bytes");
    await symlink(
      join(recordings, sessionA1, "shots", "a.png"),
      join(recordings, sessionA1, "shots", "link.png"),
    );
    await writeFile(join(recordings, sessionA1, "media", "video.webm"), "hello world");

    const createdA = await createMcpTokenForUser(USER_A, { name: "A token", expiresInDays: 30 });
    if (!createdA.ok) throw new Error("Could not create token A");
    tokenA = createdA.token;
    const createdB = await createMcpTokenForUser(USER_B, { name: "B token", expiresInDays: null });
    if (!createdB.ok) throw new Error("Could not create token B");
    tokenB = createdB.token;

    const expiring = await createMcpTokenForUser(USER_A, { name: "Expiring", expiresInDays: 1 });
    if (!expiring.ok) throw new Error("Could not create expiring token");
    expiredTokenA = expiring.token;
    await sql`
      UPDATE mcp_tokens SET expires_at = now() - interval '1 minute' WHERE id = ${expiring.record.id}::uuid
    `;
    const revoked = await createMcpTokenForUser(USER_A, { name: "Revoked", expiresInDays: 1 });
    if (!revoked.ok) throw new Error("Could not create revoked token");
    revokedTokenA = revoked.token;
    await revokeMcpTokenForUser(USER_A, revoked.record.id);

    // Route the official SDK client's fetch through the raw /mcp handler.
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(rawUrl);
      if (url.pathname === "/mcp") {
        const response = await handleMcpRequest(new Request(url, init), url);
        record(await response.clone().text());
        return response;
      }
      return originalFetch(input, init);
    });

    clientA = await connectClient(tokenA);
    clientB = await connectClient(tokenB);
  }, 30000);

  afterAll(async () => {
    try {
      await clientA?.close().catch(() => undefined);
      await clientB?.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
    try {
      const sql = await getSql();
      await sql`DELETE FROM mcp_tokens WHERE user_id IN ${sql(USERS)}`;
      await sql`DELETE FROM sessions WHERE user_id IN ${sql(USERS)}`;
      await sql`DELETE FROM tracker_connections WHERE user_id IN ${sql(USERS)}`;
    } finally {
      try {
        await closeDb();
      } finally {
        try {
          if (recordings) await rm(recordings, { recursive: true, force: true });
        } finally {
          restoreTestEnv();
        }
      }
    }
  });

  it("creates, hashes, lists and revokes tokens scoped per user", async () => {
    const sql = await getSql();
    const created = await createMcpTokenForUser(USER_A, {
      name: "  Named token  ",
      expiresInDays: null,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.record.name).toBe("Named token");
    expect(created.record.expires_at).toBeNull();
    expect(created.record.expired).toBe(false);
    expect(created.token.startsWith("snag_mcp_")).toBe(true);
    expect(created.record.token_hint).not.toContain(created.token.slice("snag_mcp_".length));
    expect("token_hash" in created.record).toBe(false);

    const rows = await sql<{ token_hash: string; token_hint: string; row_text: string }[]>`
      SELECT token_hash, token_hint, row_to_json(t)::text AS row_text
      FROM mcp_tokens t WHERE id = ${created.record.id}::uuid
    `;
    expect(rows[0]?.token_hash).toBe(hashMcpToken(created.token));
    expect(rows[0]?.token_hash).not.toBe(created.token);
    expect(rows[0]?.token_hint).toBe(created.record.token_hint);
    expect(rows[0]?.row_text).not.toContain(created.token);

    const listed = await listMcpTokensForUser(USER_A);
    expect(listed.map((t) => t.id)).toContain(created.record.id);
    expect(JSON.stringify(listed)).not.toContain(created.token);
    expect(JSON.stringify(listed)).not.toContain(hashMcpToken(created.token));
    expect(JSON.stringify(listed)).not.toContain("token_hash");

    const auth = await authenticateMcpToken(created.token);
    expect(auth).toEqual({ userId: USER_A, tokenId: created.record.id });
    const used = (await listMcpTokensForUser(USER_A)).find((t) => t.id === created.record.id);
    expect(used?.last_used_at).not.toBeNull();

    // Another user cannot revoke it.
    expect(await revokeMcpTokenForUser(USER_B, created.record.id)).toBe(false);
    expect(await authenticateMcpToken(created.token)).not.toBeNull();
    expect(await revokeMcpTokenForUser(USER_A, created.record.id)).toBe(true);
    expect(await authenticateMcpToken(created.token)).toBeNull();
    expect((await listMcpTokensForUser(USER_A)).map((t) => t.id)).not.toContain(created.record.id);
    expect(await authenticateMcpToken(expiredTokenA)).toBeNull();
    // Expired non-revoked tokens are still listed with expired: true.
    const expiredListed = (await listMcpTokensForUser(USER_A)).filter((t) => t.expired);
    expect(expiredListed.length).toBeGreaterThanOrEqual(1);

    // Revoked tokens never authenticate.
    expect(await authenticateMcpToken(revokedTokenA)).toBeNull();
    expect(await authenticateMcpToken("snag_mcp_not-a-real-token")).toBeNull();
  });

  it("validates token names and enforces the active-token limit", async () => {
    expect(await createMcpTokenForUser(USER_A, { name: "   ", expiresInDays: null })).toEqual({
      ok: false,
      problem: "name",
    });
    expect(
      await createMcpTokenForUser(USER_A, { name: "x".repeat(101), expiresInDays: null }),
    ).toEqual({ ok: false, problem: "name" });

    // An expired token does not consume the 20-token active cap.
    const sql = await getSql();
    const expiredLimit = await createMcpTokenForUser(USER_LIMIT, {
      name: "expired seed",
      expiresInDays: 1,
    });
    if (!expiredLimit.ok) throw new Error("Could not create expired seed token");
    await sql`
      UPDATE mcp_tokens SET expires_at = now() - interval '1 minute'
      WHERE id = ${expiredLimit.record.id}::uuid
    `;
    for (let i = 0; i < 20; i += 1) {
      const created = await createMcpTokenForUser(USER_LIMIT, {
        name: `t${i}`,
        expiresInDays: null,
      });
      expect(created.ok).toBe(true);
    }
    expect(await createMcpTokenForUser(USER_LIMIT, { name: "over", expiresInDays: null })).toEqual({
      ok: false,
      problem: "limit",
    });
    const listed = await listMcpTokensForUser(USER_LIMIT);
    expect(listed).toHaveLength(21);
    const active = listed.filter((token) => !token.expired);
    expect(active).toHaveLength(20);
    expect(await revokeMcpTokenForUser(USER_LIMIT, active[0]!.id)).toBe(true);
    const again = await createMcpTokenForUser(USER_LIMIT, {
      name: "now fits",
      expiresInDays: null,
    });
    expect(again.ok).toBe(true);
    expect((await listMcpTokensForUser(USER_LIMIT)).filter((t) => !t.expired)).toHaveLength(20);
  });

  it("enforces the active-token cap under concurrent creates", async () => {
    for (let i = 0; i < 18; i += 1) {
      const created = await createMcpTokenForUser(USER_CONCURRENT, {
        name: `pre${i}`,
        expiresInDays: null,
      });
      expect(created.ok).toBe(true);
    }
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        createMcpTokenForUser(USER_CONCURRENT, { name: `race${i}`, expiresInDays: null }),
      ),
    );
    const successes = results.filter((result) => result.ok);
    const limits = results.filter((result) => !result.ok && result.problem === "limit");
    expect(successes).toHaveLength(2);
    expect(limits).toHaveLength(4);
    const tokens = successes.map((result) => (result.ok ? result.token : ""));
    expect(new Set(tokens).size).toBe(2);
    expect(await authenticateMcpToken(tokens[0]!)).toMatchObject({ userId: USER_CONCURRENT });
    expect(await listMcpTokensForUser(USER_CONCURRENT)).toHaveLength(20);

    const atCap = await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        createMcpTokenForUser(USER_CONCURRENT, { name: `over${i}`, expiresInDays: null }),
      ),
    );
    expect(atCap.every((result) => !result.ok && result.problem === "limit")).toBe(true);
    expect(await listMcpTokensForUser(USER_CONCURRENT)).toHaveLength(20);
  }, 15000);

  it("authenticates /mcp and exposes only read-only tools", async () => {
    const url = new URL(`${APP_URL}/mcp`);
    const missing = await mcpRequest({
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe("Bearer");
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await missing.text()).not.toMatch(/revoked|expired|invalid token|database/i);

    for (const badToken of ["snag_mcp_bogus", revokedTokenA, expiredTokenA]) {
      const denied = await mcpRequest({
        method: "POST",
        headers: {
          authorization: `Bearer ${badToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{}",
      });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toBe("Bearer");
    }

    const forbidden = await mcpRequest({
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        origin: "https://evil.example.com",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{}",
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("cache-control")).toBe("no-store");

    for (const method of ["GET", "DELETE"]) {
      const response = await handleMcpRequest(new Request(url, { method }), url);
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }

    const parseError = await mcpRequest({
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{not json",
    });
    expect(parseError.status).toBe(400);
    expect(((await parseError.json()) as { error: { code: number } }).error.code).toBe(-32700);

    const tooLarge = await mcpRequest({
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "x".repeat(1024 * 1024 + 10),
    });
    expect(tooLarge.status).toBe(413);

    const initialize = await mcpRequest({
      method: "POST",
      headers: {
        authorization: `Bearer ${tokenA}`,
        origin: APP_URL,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "raw-it", version: "1.0.0" },
        },
      }),
    });
    expect(initialize.status).toBe(200);
    expect(initialize.headers.get("cache-control")).toBe("no-store");
    expect(initialize.headers.get("mcp-session-id")).toBeNull();
    const initialized = (await initialize.json()) as {
      result: { serverInfo: { name: string }; capabilities: { tools: unknown } };
    };
    expect(initialized.result.serverInfo.name).toBe("snag");
    expect(initialized.result.capabilities.tools).toBeTruthy();

    const listed = await clientA.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description ?? "").toMatch(/read-only/i);
      const properties = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      expect("user_id" in properties).toBe(false);
    }
  });

  it("list_sessions and get_session only show the token owner's sessions", async () => {
    const all = await callTool(clientA, "list_sessions");
    expect(all.isError).toBe(false);
    expect(all.data?.["total"]).toBe(3);
    const sessions = all.data?.["sessions"] as Record<string, unknown>[];
    expect(sessions.map((s) => s["id"])).toEqual([sessionA3, sessionA2, sessionA1]);
    expect(sessions.find((s) => s["id"] === sessionA1)).toMatchObject({
      title: "Alpha checkout",
      brief: "checkout flow",
      status: "ready",
      surface: "window",
      language: "en",
      duration_ms: 42000,
      summary: "Summary of the checkout session",
      open_issues: 2,
      issue_count: 2,
    });
    expect(JSON.stringify(all.data)).not.toContain(USER_A);

    const oldest = await callTool(clientA, "list_sessions", { order: "oldest", limit: 2 });
    expect((oldest.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA1,
      sessionA2,
    ]);
    expect(oldest.data?.["total"]).toBe(3);

    const paged = await callTool(clientA, "list_sessions", { limit: 1, offset: 1 });
    expect((paged.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA2]);

    const ready = await callTool(clientA, "list_sessions", { status: "ready" });
    expect((ready.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA1]);
    const processing = await callTool(clientA, "list_sessions", { status: "processing" });
    expect((processing.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA3,
    ]);

    const search = await callTool(clientA, "list_sessions", { query: "checkout" });
    expect((search.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA1]);
    const literalPercent = await callTool(clientA, "list_sessions", { query: "%" });
    expect((literalPercent.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA2,
    ]);
    const summarySearch = await callTool(clientA, "list_sessions", { query: "Summary of" });
    expect((summarySearch.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA1,
    ]);

    const session = await callTool(clientA, "get_session", { session_id: sessionA1 });
    expect(session.isError).toBe(false);
    expect(session.data).toMatchObject({
      id: sessionA1,
      title: "Alpha checkout",
      summary: "Summary of the checkout session",
      ai_checks: 2,
      ai_input_tokens: 100,
      ai_output_tokens: 20,
      ai_speech_ms: 500,
      counts: {
        issues: 2,
        open_issues: 2,
        sightings: 3,
        questions: 2,
        markers: 2,
        transcript_segments: 3,
        media: 1,
      },
    });
    expect(session.data?.["ai_cost_usd"]).toBeCloseTo(0.012345, 6);
    expect(JSON.stringify(session.data)).not.toContain("user_id");
    expect(JSON.stringify(session.data)).not.toContain(USER_A);

    const notOwned = await callTool(clientB, "get_session", { session_id: sessionA1 });
    expect(notOwned.isError).toBe(true);
    expect(notOwned.text).toBe("Session not found");
    const missing = await callTool(clientA, "get_session", {
      session_id: "99999999-9999-4999-8999-999999999999",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe("Session not found");

    const listB = await callTool(clientB, "list_sessions");
    expect(listB.data?.["total"]).toBe(1);
    expect((listB.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionB1]);
  });

  it("issues, sightings, questions, markers and transcript are owner-scoped and filterable", async () => {
    const issues = await callTool(clientA, "get_issues", { session_id: sessionA1 });
    expect(issues.isError).toBe(false);
    expect(issues.data?.["total"]).toBe(2);
    const issueList = issues.data?.["issues"] as Record<string, unknown>[];
    const first = issueList.find((i) => i["id"] === issueA1);
    expect(first).toMatchObject({
      session_id: sessionA1,
      session_title: "Alpha checkout",
      title: "Broken pay button",
      description: "clicked pay and nothing happened",
      steps: "1. Open checkout\n2. Click pay",
      expected: "Payment starts",
      actual: "Nothing happens",
      notes: "seen on desktop",
      type: "functional",
      severity: "high",
      source: "user",
      status: "open",
      quote: "it broke",
      screenshot_path: `${sessionA1}/shots/a.png`,
    });
    expect(first?.["confidence"]).toBeCloseTo(0.9, 5);
    expect((first?.["sightings"] as Record<string, unknown>[]).map((s) => s["at_ms"])).toEqual([
      1500, 2500,
    ]);

    const filtered = await callTool(clientA, "get_issues", {
      type: "functional",
      severity: "high",
      status: "open",
      query: "pay",
    });
    expect(filtered.data?.["total"]).toBe(1);
    expect(
      ((filtered.data?.["issues"] as Record<string, unknown>[])[0] as Record<string, unknown>)[
        "id"
      ],
    ).toBe(issueA1);
    const percentIssues = await callTool(clientA, "get_issues", { query: "%" });
    expect(percentIssues.data?.["total"]).toBe(0);
    const allIssuesB = await callTool(clientB, "get_issues");
    expect(allIssuesB.data?.["total"]).toBe(1);
    const deniedIssues = await callTool(clientB, "get_issues", { session_id: sessionA1 });
    expect(deniedIssues.isError).toBe(true);
    expect(deniedIssues.text).toBe("Session not found");
    const issuesBFiltered = await callTool(clientB, "get_issues", { query: "pay" });
    expect(issuesBFiltered.data?.["total"]).toBe(0);

    const sightings = await callTool(clientA, "get_sightings", { session_id: sessionA1 });
    expect(sightings.data?.["total"]).toBe(3);
    const sightingList = sightings.data?.["sightings"] as Record<string, unknown>[];
    expect(sightingList.map((s) => s["at_ms"])).toEqual([1500, 2500, 5100]);
    expect(sightingList.find((s) => s["at_ms"] === 2500)).toMatchObject({
      issue_id: issueA1,
      source: "picture",
      note: "seen again",
      screenshot_path: `${sessionA1}/shots/a.png`,
    });
    const byIssue = await callTool(clientA, "get_sightings", { issue_id: issueA1 });
    expect(byIssue.data?.["total"]).toBe(2);
    const bySource = await callTool(clientA, "get_sightings", {
      session_id: sessionA1,
      source: "picture",
    });
    expect(bySource.data?.["total"]).toBe(2);
    const deniedSightings = await callTool(clientB, "get_sightings", { session_id: sessionA1 });
    expect(deniedSightings.isError).toBe(true);
    expect(deniedSightings.text).toBe("Session not found");
    const deniedIssue = await callTool(clientB, "get_sightings", { issue_id: issueA1 });
    expect(deniedIssue.isError).toBe(true);
    expect(deniedIssue.text).toBe("Issue not found");
    const sightingsB = await callTool(clientB, "get_sightings", {});
    expect(sightingsB.data?.["total"]).toBe(1);

    const questions = await callTool(clientA, "get_questions", { session_id: sessionA1 });
    expect(questions.data?.["total"]).toBe(2);
    const openQuestions = await callTool(clientA, "get_questions", {
      session_id: sessionA1,
      status: "open",
    });
    expect(openQuestions.data?.["total"]).toBe(1);
    const question = (openQuestions.data?.["questions"] as Record<string, unknown>[])[0];
    expect(question).toMatchObject({
      question: "Is this a bug?",
      status: "open",
      issue_id: issueA1,
      candidate: { title: "Broken pay button" },
    });
    const deniedQuestions = await callTool(clientB, "get_questions", { session_id: sessionA1 });
    expect(deniedQuestions.isError).toBe(true);
    expect(deniedQuestions.text).toBe("Session not found");

    const markers = await callTool(clientA, "get_markers", { session_id: sessionA1 });
    expect(markers.data?.["total"]).toBe(2);
    expect((markers.data?.["markers"] as { at_ms: number }[]).map((m) => m.at_ms)).toEqual([
      1000, 4000,
    ]);
    const deniedMarkers = await callTool(clientB, "get_markers", { session_id: sessionA1 });
    expect(deniedMarkers.isError).toBe(true);
    expect(deniedMarkers.text).toBe("Session not found");

    const transcript = await callTool(clientA, "get_transcript", { session_id: sessionA1 });
    expect(transcript.data?.["total"]).toBe(3);
    expect(transcript.data?.["truncated"]).toBe(false);
    expect(
      (transcript.data?.["segments"] as { start_ms: number }[]).map((s) => s.start_ms),
    ).toEqual([0, 1000, 2000]);
    const searchTranscript = await callTool(clientA, "get_transcript", {
      session_id: sessionA1,
      query: "pay",
    });
    expect(searchTranscript.data?.["total"]).toBe(1);
    expect((searchTranscript.data?.["segments"] as { text: string }[])[0]?.text).toBe(
      "Click the pay button",
    );
    const ranged = await callTool(clientA, "get_transcript", {
      session_id: sessionA1,
      start_ms: 1500,
      end_ms: 2500,
    });
    expect((ranged.data?.["segments"] as { start_ms: number }[]).map((s) => s.start_ms)).toEqual([
      1000, 2000,
    ]);
    const pagedTranscript = await callTool(clientA, "get_transcript", {
      session_id: sessionA1,
      limit: 1,
      offset: 2,
    });
    expect(pagedTranscript.data?.["total"]).toBe(3);
    expect(pagedTranscript.data?.["truncated"]).toBe(false);
    const truncated = await callTool(clientA, "get_transcript", {
      session_id: sessionA1,
      limit: 1,
    });
    expect(truncated.data?.["truncated"]).toBe(true);
    const deniedTranscript = await callTool(clientB, "get_transcript", { session_id: sessionA1 });
    expect(deniedTranscript.isError).toBe(true);
    expect(deniedTranscript.text).toBe("Session not found");
  });

  it("returns relative media paths with authenticated URLs and owner-only screenshots", async () => {
    const media = await callTool(clientA, "get_media", { session_id: sessionA1 });
    expect(media.isError).toBe(false);
    const files = media.data?.["media"] as Record<string, unknown>[];
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({
      track: "screen",
      kind: "video",
      label: "Screen",
      path: `${sessionA1}/media/video.webm`,
      url: `${APP_URL}/api/files/${sessionA1}/media/video.webm`,
      mime_type: "video/webm",
      size_bytes: 11,
      duration_ms: 42000,
    });
    expect(JSON.stringify(media.data)).not.toContain(recordings);
    expect(JSON.stringify(media.data)).not.toContain(USER_A);
    const uppercaseMedia = await callTool(clientA, "get_media", {
      session_id: sessionA1.toUpperCase(),
    });
    expect(uppercaseMedia.isError).toBe(false);
    const uppercaseFiles = uppercaseMedia.data?.["media"] as Record<string, unknown>[];
    expect(uppercaseFiles[0]).toMatchObject({
      path: `${sessionA1}/media/video.webm`,
      url: `${APP_URL}/api/files/${sessionA1}/media/video.webm`,
    });
    const deniedMedia = await callTool(clientB, "get_media", { session_id: sessionA1 });
    expect(deniedMedia.isError).toBe(true);
    expect(deniedMedia.text).toBe("Session not found");
    const deniedUppercaseMedia = await callTool(clientB, "get_media", {
      session_id: sessionA1.toUpperCase(),
    });
    expect(deniedUppercaseMedia.isError).toBe(true);
    expect(deniedUppercaseMedia.text).toBe("Session not found");

    const shot = await callTool(clientA, "get_screenshot", { path: `${sessionA1}/shots/a.png` });
    expect(shot.isError).toBe(false);
    const image = (shot.content as { type: string; data?: string; mimeType?: string }[]).find(
      (item) => item.type === "image",
    );
    expect(image?.mimeType).toBe("image/png");
    expect(image?.data).toBe(Buffer.from("png-bytes").toString("base64"));
    expect(shot.text).toContain("Screenshot a.png");
    expect(shot.text).not.toContain(recordings);

    const uppercaseShot = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1.toUpperCase()}/shots/a.png`,
    });
    expect(uppercaseShot.isError).toBe(false);
    const uppercaseImage = (
      uppercaseShot.content as { type: string; data?: string; mimeType?: string }[]
    ).find((item) => item.type === "image");
    expect(uppercaseImage?.mimeType).toBe("image/png");
    expect(uppercaseImage?.data).toBe(Buffer.from("png-bytes").toString("base64"));

    const deniedShot = await callTool(clientB, "get_screenshot", {
      path: `${sessionA1}/shots/a.png`,
    });
    expect(deniedShot.isError).toBe(true);
    expect(deniedShot.text).toBe("Not found");
    const deniedUppercaseShot = await callTool(clientB, "get_screenshot", {
      path: `${sessionA1.toUpperCase()}/shots/a.png`,
    });
    expect(deniedUppercaseShot.isError).toBe(true);
    expect(deniedUppercaseShot.text).toBe("Not found");
    const symlinkShot = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/shots/link.png`,
    });
    expect(symlinkShot.isError).toBe(true);
    expect(symlinkShot.text).toBe("Not found");
    const wrongCaseFolder = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/SHOTS/a.png`,
    });
    expect(wrongCaseFolder.isError).toBe(true);
    expect(wrongCaseFolder.text).toBe("Not found");
    const missingShot = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/shots/missing.png`,
    });
    expect(missingShot.isError).toBe(true);
    expect(missingShot.text).toBe("Not found");
    const wrongFolder = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/media/video.webm`,
    });
    expect(wrongFolder.isError).toBe(true);
    expect(wrongFolder.text).toBe("Not found");
    const traversal = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/shots/../media/video.webm`,
    });
    expect(traversal.isError).toBe(true);
    expect(traversal.text).toBe("Not found");

    const big = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/shots/big.png`,
    });
    expect(big.isError).toBe(true);
    expect(big.text).toContain(`${APP_URL}/api/files/${sessionA1}/shots/big.png`);
    expect(big.text).toMatch(/4 MiB/);
    expect((big.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);

    const doc = await callTool(clientA, "get_screenshot", {
      path: `${sessionA1}/shots/doc.pdf`,
    });
    expect(doc.isError).toBe(true);
    expect(doc.text).toContain(`${APP_URL}/api/files/${sessionA1}/shots/doc.pdf`);
    expect(doc.text).toMatch(/cannot be returned as an image/);
    expect((doc.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);
  });

  it("serves /api/files with read-only MCP bearer tokens and leaves TUS cookie-only", async () => {
    const cookieA = await createSessionCookieForTest(USER_A, "a@example.com");
    const shotUrl = new URL(`${APP_URL}/api/files/${sessionA1}/shots/write.png`);
    const upload = await handleFileApi(
      new Request(shotUrl, {
        method: "PUT",
        headers: { cookie: cookieA },
        body: "jpeg-data",
      }),
      shotUrl,
    );
    expect(upload.status).toBe(200);

    const bearerGet = await handleFileApi(
      new Request(shotUrl, { headers: { authorization: `Bearer ${tokenA}` } }),
      shotUrl,
    );
    expect(bearerGet.status).toBe(200);
    expect(await bearerGet.text()).toBe("jpeg-data");

    const bearerHead = await handleFileApi(
      new Request(shotUrl, { method: "HEAD", headers: { authorization: `Bearer ${tokenA}` } }),
      shotUrl,
    );
    expect(bearerHead.status).toBe(200);
    expect(await bearerHead.text()).toBe("");

    const mediaUrl = new URL(`${APP_URL}/api/files/${sessionA1}/media/video.webm`);
    const bearerMedia = await handleFileApi(
      new Request(mediaUrl, { headers: { authorization: `Bearer ${tokenA}` } }),
      mediaUrl,
    );
    expect(bearerMedia.status).toBe(200);
    expect(await bearerMedia.text()).toBe("hello world");

    const otherToken = await handleFileApi(
      new Request(shotUrl, { headers: { authorization: `Bearer ${tokenB}` } }),
      shotUrl,
    );
    expect(otherToken.status).toBe(404);
    expect(await otherToken.text()).toBe("Not found");

    const noAuth = await handleFileApi(new Request(shotUrl), shotUrl);
    expect(noAuth.status).toBe(401);
    const badToken = await handleFileApi(
      new Request(shotUrl, { headers: { authorization: "Bearer snag_mcp_nope" } }),
      shotUrl,
    );
    expect(badToken.status).toBe(401);
    const revoked = await handleFileApi(
      new Request(shotUrl, { headers: { authorization: `Bearer ${revokedTokenA}` } }),
      shotUrl,
    );
    expect(revoked.status).toBe(401);
    const expired = await handleFileApi(
      new Request(shotUrl, { headers: { authorization: `Bearer ${expiredTokenA}` } }),
      shotUrl,
    );
    expect(expired.status).toBe(401);

    const tokenPut = await handleFileApi(
      new Request(shotUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${tokenA}` },
        body: "hacked",
      }),
      shotUrl,
    );
    expect(tokenPut.status).toBe(403);
    const tokenDelete = await handleFileApi(
      new Request(shotUrl, {
        method: "DELETE",
        headers: { authorization: `Bearer ${tokenA}` },
      }),
      shotUrl,
    );
    expect(tokenDelete.status).toBe(403);
    const unchanged = await handleFileApi(
      new Request(shotUrl, { headers: { cookie: cookieA } }),
      shotUrl,
    );
    expect(await unchanged.text()).toBe("jpeg-data");

    // TUS uploads remain cookie-only.
    const tusWithToken = await handleTusRequest(
      new Request(`${APP_URL}/files`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenA}`,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": "4",
          "Upload-Metadata": `objectName ${Buffer.from(`${sessionA1}/media/other.webm`).toString("base64")}`,
        },
      }),
    );
    expect(tusWithToken.status).toBe(401);
  });

  it("never leaks configured secrets, hashes or other users' data in tool outputs", () => {
    const allOutputs = recorded.join("\n");
    expect(allOutputs).not.toContain(DEEPSEEK_SECRET);
    expect(allOutputs).not.toContain(APP_ENCRYPTION_SECRET);
    expect(allOutputs).not.toContain(TRACKER_ENCRYPTED_FIXTURE);
    expect(allOutputs).not.toContain(hashMcpToken(tokenA));
    expect(allOutputs).not.toContain(hashMcpToken(tokenB));
    expect(allOutputs).not.toContain(tokenA);
    expect(allOutputs).not.toContain(tokenB);
    expect(allOutputs).not.toContain("encrypted_key");
    expect(allOutputs).not.toContain("token_hash");
    expect(allOutputs).not.toContain(recordings);
    expect(allOutputs).not.toContain(USER_A);
    expect(allOutputs).not.toContain(USER_B);
  });
});
