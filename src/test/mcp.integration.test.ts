// @vitest-environment node
import { createHash, randomBytes } from "node:crypto";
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
import { handleOAuthRequest } from "@/lib/oauth-http.server";
import {
  MAX_OAUTH_CLIENTS,
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  authenticateOAuthAccessToken,
  hashOAuthValue,
  listMcpConnectionsForUser,
  pkceChallengeForVerifier,
  pruneOAuthData,
  revokeMcpConnectionForUser,
  signFileUrl,
} from "@/lib/oauth.server";
import { createSessionCookieForTest } from "./test-helpers";

const TEST_URL = process.env["TEST_DATABASE_URL"];
const run = TEST_URL ? describe : describe.skip;

const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const USER_A = `it-mcp-a-${suffix}`;
const USER_B = `it-mcp-b-${suffix}`;
const USERS = [USER_A, USER_B];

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

const DEEPSEEK_SECRET = ["it", "deepseek", "secret", "key", "9f8e7d6c5b4a"].join("-");
const APP_ENCRYPTION_SECRET = "it-app-encryption-secret-0123456789abcdef0123456789abcdef";
const TRACKER_ENCRYPTED_FIXTURE = "v1.encrypted-tracker-key-fixture-DO-NOT-LEAK";
const APP_URL = "http://localhost:3000";
const REDIRECT_A = "http://127.0.0.1:53682/callback";
const REDIRECT_B = "https://client-b.example.com/callback";
const REDIRECT_EPHEMERAL = "http://127.0.0.1:53683/callback";
const REDIRECT_RACE = "http://127.0.0.1:53684/callback";

let recordings = "";
let sessionA1 = "";
let sessionA2 = "";
let sessionA3 = "";
let sessionB1 = "";
let issueA1 = "";
let issueA2 = "";
let issueB1 = "";
let cookieA = "";
let cookieB = "";

const registeredClientIds: string[] = [];
let clientAId = "";
let clientBId = "";
let accessA = "";
let refreshA = "";
let accessB = "";
let refreshB = "";
let signedMediaUrlA = "";
let mcpClientA: Client;
let mcpClientB: Client;
const recorded: string[] = [];

function record(text: string) {
  recorded.push(text);
}

function pkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallengeForVerifier(verifier) };
}

async function callOAuth(url: URL, init?: RequestInit): Promise<Response> {
  const response = await handleOAuthRequest(new Request(url, init), url);
  if (!response) throw new Error(`No OAuth handler for ${url.pathname}`);
  return response;
}

interface RegisteredClient {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: string;
}

async function registerClient(
  clientName: string,
  redirectUris: string[],
  extra: Record<string, unknown> = {},
): Promise<RegisteredClient> {
  const url = new URL(`${APP_URL}/oauth/register`);
  const response = await callOAuth(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: redirectUris, ...extra }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as RegisteredClient;
  registeredClientIds.push(body.client_id);
  return body;
}

function authorizeUrl(options: {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state?: string;
  scope?: string;
  resource?: string;
  responseType?: string;
  method?: string;
}): URL {
  const url = new URL(`${APP_URL}/oauth/authorize`);
  url.searchParams.set("response_type", options.responseType ?? "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("code_challenge", options.challenge);
  url.searchParams.set("code_challenge_method", options.method ?? "S256");
  if (options.state !== undefined) url.searchParams.set("state", options.state);
  if (options.scope !== undefined) url.searchParams.set("scope", options.scope);
  if (options.resource !== undefined) url.searchParams.set("resource", options.resource);
  return url;
}

async function consentPage(
  options: Parameters<typeof authorizeUrl>[0],
  cookie: string,
): Promise<{ url: URL; response: Response; html: string; consentToken: string }> {
  const url = authorizeUrl(options);
  const response = await callOAuth(url, { headers: { cookie } });
  const html = await response.text();
  const consentToken = /name="consent_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
  return { url, response, html, consentToken };
}

async function submitConsent(
  cookie: string | null,
  consentToken: string,
  decision: string,
): Promise<Response> {
  const url = new URL(`${APP_URL}/oauth/authorize`);
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
  };
  if (cookie) headers["cookie"] = cookie;
  return callOAuth(url, {
    method: "POST",
    headers,
    body: new URLSearchParams({ consent_token: consentToken, decision }).toString(),
  });
}

async function authorizeCode(options: {
  clientId: string;
  redirectUri: string;
  cookie: string;
  verifier: string;
  challenge: string;
  state?: string;
  scope?: string;
  resource?: string;
}): Promise<string> {
  const page = await consentPage(
    {
      clientId: options.clientId,
      redirectUri: options.redirectUri,
      challenge: options.challenge,
      state: options.state ?? "state-1",
      scope: options.scope ?? "snag:read",
      resource: options.resource ?? `${APP_URL}/mcp`,
    },
    options.cookie,
  );
  expect(page.response.status).toBe(200);
  expect(page.consentToken).not.toBe("");
  const response = await submitConsent(options.cookie, page.consentToken, "allow");
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  const expected = new URL(options.redirectUri);
  expect(`${location.origin}${location.pathname}`).toBe(`${expected.origin}${expected.pathname}`);
  expect(location.searchParams.get("state")).toBe(options.state ?? "state-1");
  const code = location.searchParams.get("code");
  if (!code) throw new Error("No authorization code in redirect");
  return code;
}

async function postToken(params: Record<string, string>): Promise<Response> {
  const url = new URL(`${APP_URL}/oauth/token`);
  return callOAuth(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function exchangeCode(
  clientId: string,
  code: string,
  redirectUri: string,
  codeVerifier: string,
  resource?: string,
): Promise<TokenResponse> {
  const params: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  };
  if (resource !== undefined) params["resource"] = resource;
  const response = await postToken(params);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
  return (await response.json()) as TokenResponse;
}

async function refreshTokens(
  clientId: string,
  refreshToken: string,
  scope?: string,
  resource?: string,
): Promise<TokenResponse> {
  const params: Record<string, string> = {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  };
  if (scope !== undefined) params["scope"] = scope;
  if (resource !== undefined) params["resource"] = resource;
  const response = await postToken(params);
  expect(response.status).toBe(200);
  return (await response.json()) as TokenResponse;
}

async function freshGrant(clientId: string, redirectUri: string, cookie: string) {
  const pkce = pkcePair();
  const code = await authorizeCode({
    clientId,
    redirectUri,
    cookie,
    verifier: pkce.verifier,
    challenge: pkce.challenge,
  });
  const tokens = await exchangeCode(clientId, code, redirectUri, pkce.verifier);
  return { code, ...pkce, ...tokens };
}

async function activeTokenCount(userId: string, clientId: string): Promise<number> {
  const sql = await getSql();
  const rows = await sql<{ total: number }[]>`
    SELECT count(*)::int AS total FROM (
      SELECT id FROM oauth_access_tokens
      WHERE user_id = ${userId} AND client_id = ${clientId}
        AND revoked_at IS NULL AND expires_at > now()
      UNION ALL
      SELECT id FROM oauth_refresh_tokens
      WHERE user_id = ${userId} AND client_id = ${clientId}
        AND revoked_at IS NULL AND expires_at > now()
    ) t
  `;
  return rows[0]?.total ?? 0;
}

async function mcpPost(
  token: string | null,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const url = new URL(`${APP_URL}/mcp`);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...options.headers,
  };
  if (token) headers["authorization"] = `Bearer ${token}`;
  const response = await handleMcpRequest(
    new Request(url, { method: options.method ?? "POST", headers, body: options.body ?? "{}" }),
    url,
  );
  record(await response.clone().text());
  return response;
}

async function mcpInitialize(token: string): Promise<Response> {
  return mcpPost(token, {
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "it", version: "1.0.0" },
      },
    }),
  });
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

async function connectClient(accessToken: string): Promise<Client> {
  const client = new Client({ name: "snag-it", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${APP_URL}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  return client;
}

run("OAuth MCP server (TEST_DATABASE_URL)", () => {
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

    cookieA = await createSessionCookieForTest(USER_A, "a@example.com");
    cookieB = await createSessionCookieForTest(USER_B, "b@example.com");

    // Authorize one OAuth client for A and one for B through the full consent flow.
    const clientA = await registerClient("Claude Desktop", [REDIRECT_A]);
    clientAId = clientA.client_id;
    const pkceA = pkcePair();
    const codeA = await authorizeCode({
      clientId: clientAId,
      redirectUri: REDIRECT_A,
      cookie: cookieA,
      verifier: pkceA.verifier,
      challenge: pkceA.challenge,
    });
    const tokensA = await exchangeCode(clientAId, codeA, REDIRECT_A, pkceA.verifier);
    accessA = tokensA.access_token;
    refreshA = tokensA.refresh_token;

    const clientB = await registerClient("Other App", [REDIRECT_B]);
    clientBId = clientB.client_id;
    const pkceB = pkcePair();
    const codeB = await authorizeCode({
      clientId: clientBId,
      redirectUri: REDIRECT_B,
      cookie: cookieB,
      verifier: pkceB.verifier,
      challenge: pkceB.challenge,
    });
    const tokensB = await exchangeCode(clientBId, codeB, REDIRECT_B, pkceB.verifier);
    accessB = tokensB.access_token;
    refreshB = tokensB.refresh_token;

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

    mcpClientA = await connectClient(accessA);
    mcpClientB = await connectClient(accessB);
  }, 30000);

  afterAll(async () => {
    try {
      await mcpClientA?.close().catch(() => undefined);
      await mcpClientB?.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
    try {
      const sql = await getSql();
      await sql`DELETE FROM oauth_access_tokens WHERE user_id IN ${sql(USERS)}`;
      await sql`DELETE FROM oauth_refresh_tokens WHERE user_id IN ${sql(USERS)}`;
      await sql`DELETE FROM oauth_authorization_codes WHERE user_id IN ${sql(USERS)}`;
      if (registeredClientIds.length > 0) {
        await sql`DELETE FROM oauth_clients WHERE client_id IN ${sql(registeredClientIds)}`;
      }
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

  it("publishes OAuth metadata and validates dynamic client registration", async () => {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const url = new URL(`${APP_URL}${path}`);
      const response = await callOAuth(url);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        resource: `${APP_URL}/mcp`,
        authorization_servers: [APP_URL],
        scopes_supported: ["snag:read"],
        bearer_methods_supported: ["header"],
        resource_name: "Snag",
      });
      const post = await callOAuth(url, { method: "POST" });
      expect(post.status).toBe(405);
      expect(post.headers.get("allow")).toBe("GET, HEAD");
      const head = await callOAuth(url, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    }
    for (const path of [
      "/.well-known/oauth-authorization-server",
      "/.well-known/oauth-authorization-server/mcp",
    ]) {
      const url = new URL(`${APP_URL}${path}`);
      const response = await callOAuth(url);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        issuer: APP_URL,
        authorization_endpoint: `${APP_URL}/oauth/authorize`,
        token_endpoint: `${APP_URL}/oauth/token`,
        registration_endpoint: `${APP_URL}/oauth/register`,
        revocation_endpoint: `${APP_URL}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        scopes_supported: ["snag:read"],
      });
      const post = await callOAuth(url, { method: "POST" });
      expect(post.status).toBe(405);
    }

    const registerUrl = new URL(`${APP_URL}/oauth/register`);
    for (const bad of [
      { redirect_uris: [] },
      { redirect_uris: ["http://evil.example.com/cb"] },
      { redirect_uris: ["https://client.example.com/cb#frag"] },
      { redirect_uris: ["https://user:pass@client.example.com/cb"] },
      {
        redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client.example.com/${i}`),
      },
    ]) {
      const response = await callOAuth(registerUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(bad),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
    }
    const badJson = await callOAuth(registerUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({ error: "invalid_client_metadata" });
    const wrongType = await callOAuth(registerUrl, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);
    expect((await callOAuth(registerUrl)).status).toBe(405);
    expect(
      (
        await callOAuth(registerUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            redirect_uris: ["https://x.example/cb"],
            client_name: "x".repeat(101),
          }),
        })
      ).status,
    ).toBe(400);

    // Server overrides client metadata to public PKCE; no client_secret is accepted/returned.
    const registered = await registerClient(
      "DCR Client",
      ["https://dcr.example.com/cb", REDIRECT_A],
      {
        grant_types: ["client_credentials"],
        response_types: ["token"],
        token_endpoint_auth_method: "client_secret_basic",
        client_secret: "should-not-be-stored",
      },
    );
    expect(registered.client_id.startsWith("snag_oauth_")).toBe(true);
    expect(Number.isInteger(registered.client_id_issued_at)).toBe(true);
    expect(registered.client_name).toBe("DCR Client");
    expect(registered.redirect_uris).toEqual(["https://dcr.example.com/cb", REDIRECT_A]);
    expect(registered.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(registered.response_types).toEqual(["code"]);
    expect(registered.token_endpoint_auth_method).toBe("none");
    expect(JSON.stringify(registered)).not.toContain("client_secret");

    const defaultName = await registerClient("   ", ["http://[::1]:4000/cb"]);
    expect(defaultName.client_name).toBe("MCP client");
  });

  it("protects /oauth/authorize, validates params, escapes consent HTML and supports deny", async () => {
    const pkce = pkcePair();
    const authorize = authorizeUrl({
      clientId: clientAId,
      redirectUri: REDIRECT_A,
      challenge: pkce.challenge,
      state: "state-xyz",
    });

    const unauth = await callOAuth(authorize);
    expect(unauth.status).toBe(302);
    const loginLocation = unauth.headers.get("location") ?? "";
    expect(loginLocation.startsWith("/auth/login?next=")).toBe(true);
    const next = new URL(loginLocation, APP_URL).searchParams.get("next");
    expect(next).toBe(`/oauth/authorize${authorize.search}`);

    const unknownClient = await callOAuth(
      new URL(
        `${APP_URL}/oauth/authorize?response_type=code&client_id=unknown&redirect_uri=${encodeURIComponent(REDIRECT_A)}&code_challenge=${pkce.challenge}&code_challenge_method=S256`,
      ),
      { headers: { cookie: cookieA } },
    );
    expect(unknownClient.status).toBe(400);
    expect(unknownClient.headers.get("location")).toBeNull();
    expect(unknownClient.headers.get("cache-control")).toBe("no-store");

    const badRedirect = await callOAuth(
      authorizeUrl({
        clientId: clientAId,
        redirectUri: "https://evil.example.com/cb",
        challenge: pkce.challenge,
      }),
      { headers: { cookie: cookieA } },
    );
    expect(badRedirect.status).toBe(400);
    expect(badRedirect.headers.get("location")).toBeNull();

    const badScope = await callOAuth(
      authorizeUrl({
        clientId: clientAId,
        redirectUri: REDIRECT_A,
        challenge: pkce.challenge,
        state: "s1",
        scope: "snag:write",
      }),
    );
    expect(badScope.status).toBe(302);
    const scopeLocation = new URL(badScope.headers.get("location") ?? "");
    expect(scopeLocation.searchParams.get("error")).toBe("invalid_scope");
    expect(scopeLocation.searchParams.get("state")).toBe("s1");

    const badResource = await callOAuth(
      authorizeUrl({
        clientId: clientAId,
        redirectUri: REDIRECT_A,
        challenge: pkce.challenge,
        state: "s2",
        resource: "https://evil.example.com/mcp",
      }),
    );
    expect(badResource.status).toBe(302);
    const resourceLocation = new URL(badResource.headers.get("location") ?? "");
    expect(resourceLocation.searchParams.get("error")).toBe("invalid_target");
    expect(resourceLocation.searchParams.get("state")).toBe("s2");

    const badResponseType = await callOAuth(
      authorizeUrl({
        clientId: clientAId,
        redirectUri: REDIRECT_A,
        challenge: pkce.challenge,
        state: "s3",
        responseType: "token",
      }),
    );
    expect(badResponseType.status).toBe(302);
    expect(new URL(badResponseType.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "unsupported_response_type",
    );

    const badMethod = await callOAuth(
      authorizeUrl({
        clientId: clientAId,
        redirectUri: REDIRECT_A,
        challenge: pkce.challenge,
        state: "s4",
        method: "plain",
      }),
    );
    expect(badMethod.status).toBe(302);
    expect(new URL(badMethod.headers.get("location") ?? "").searchParams.get("error")).toBe(
      "invalid_request",
    );

    // Consent page: headers, escaping of malicious client_name and form action.
    const malicious = await registerClient(`<script>alert("x")</script> & "Co"`, [
      "https://malicious.example.com/cb",
    ]);
    const page = await consentPage(
      {
        clientId: malicious.client_id,
        redirectUri: "https://malicious.example.com/cb",
        challenge: pkce.challenge,
        state: "s5",
      },
      cookieA,
    );
    expect(page.response.status).toBe(200);
    expect(page.response.headers.get("cache-control")).toBe("no-store");
    expect(page.response.headers.get("x-frame-options")).toBe("DENY");
    expect(page.response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(page.response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(page.html).not.toContain(`<script>alert("x")</script>`);
    expect(page.html).toContain(
      `&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &quot;Co&quot;`,
    );
    expect(page.html).toContain("a@example.com");
    expect(page.html).toContain("malicious.example.com");
    expect(page.html).toContain(
      "Read your Snag QA sessions, issues, transcripts, screenshots and recordings",
    );
    expect(page.html).not.toContain("<script");
    expect(page.consentToken).not.toBe("");

    // Deny redirects with access_denied and preserves state, without issuing a code.
    const denied = await submitConsent(cookieA, page.consentToken, "deny");
    expect(denied.status).toBe(302);
    const deniedLocation = new URL(denied.headers.get("location") ?? "");
    expect(`${deniedLocation.origin}${deniedLocation.pathname}`).toBe(
      "https://malicious.example.com/cb",
    );
    expect(deniedLocation.searchParams.get("error")).toBe("access_denied");
    expect(deniedLocation.searchParams.get("state")).toBe("s5");
    expect(deniedLocation.searchParams.get("code")).toBeNull();

    // POST consent edge cases: unauthenticated, tampered token, wrong account, bad decision.
    expect((await submitConsent(null, page.consentToken, "allow")).status).toBe(401);
    expect((await submitConsent(cookieA, `${page.consentToken}x`, "allow")).status).toBe(400);
    expect((await submitConsent(cookieB, page.consentToken, "allow")).status).toBe(403);
    expect((await submitConsent(cookieA, page.consentToken, "maybe")).status).toBe(400);
    const crossSite = await callOAuth(new URL(`${APP_URL}/oauth/authorize`), {
      method: "POST",
      headers: {
        origin: "https://evil.example.com",
        "content-type": "application/x-www-form-urlencoded",
        cookie: cookieA,
      },
      body: `consent_token=${encodeURIComponent(page.consentToken)}&decision=allow`,
    });
    expect(crossSite.status).toBe(403);
  });

  it("exchanges codes with PKCE, hashes tokens, preserves authorized_at, rotates/revokes safely", async () => {
    const sql = await getSql();
    const client = await registerClient("Lifecycle Client", [REDIRECT_EPHEMERAL]);
    const clientId = client.client_id;
    const expectedResource = `${APP_URL}/mcp`;
    const revokeUrl = new URL(`${APP_URL}/oauth/revoke`);

    // Wrong PKCE verifier, redirect or client must not consume the code.
    const pkce = pkcePair();
    const code = await authorizeCode({
      clientId,
      redirectUri: REDIRECT_EPHEMERAL,
      cookie: cookieA,
      verifier: pkce.verifier,
      challenge: pkce.challenge,
      state: "lifecycle",
    });
    const wrongVerifier = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: pkcePair().verifier,
    });
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
    const wrongRedirect = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: `${REDIRECT_EPHEMERAL}/wrong`,
      code_verifier: pkce.verifier,
    });
    expect(await wrongRedirect.json()).toMatchObject({ error: "invalid_grant" });
    const wrongClient = await postToken({
      grant_type: "authorization_code",
      client_id: clientBId,
      code,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: pkce.verifier,
    });
    expect(await wrongClient.json()).toMatchObject({ error: "invalid_grant" });
    const unknownClient = await postToken({
      grant_type: "authorization_code",
      client_id: "snag_oauth_unknown",
      code,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: pkce.verifier,
    });
    expect(unknownClient.status).toBe(400);
    expect(await unknownClient.json()).toMatchObject({ error: "invalid_client" });

    // RFC 8707 resource validation at the token endpoint.
    const badCodeResource = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: pkce.verifier,
      resource: "https://other.example.com/mcp",
    });
    expect(badCodeResource.status).toBe(400);
    expect(await badCodeResource.json()).toMatchObject({ error: "invalid_target" });

    const first = await exchangeCode(
      clientId,
      code,
      REDIRECT_EPHEMERAL,
      pkce.verifier,
      expectedResource,
    );
    expect(first.access_token.startsWith("snag_oa_at_")).toBe(true);
    expect(first.refresh_token.startsWith("snag_oa_rt_")).toBe(true);
    expect(first).toMatchObject({
      token_type: "Bearer",
      expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
      scope: "snag:read",
    });

    // Code replay is rejected.
    const replay = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: pkce.verifier,
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    // Only hashes are stored, never raw codes/tokens.
    const codeRow = await sql<{ code_hash: string; used_at: unknown; row_text: string }[]>`
      SELECT code_hash, used_at, row_to_json(t)::text AS row_text
      FROM oauth_authorization_codes t WHERE code_hash = ${hashOAuthValue(code)}
    `;
    expect(codeRow).toHaveLength(1);
    expect(codeRow[0]?.used_at).not.toBeNull();
    expect(codeRow[0]?.row_text).not.toContain(code);
    const accessRow = await sql<{ token_hash: string; row_text: string }[]>`
      SELECT token_hash, row_to_json(t)::text AS row_text
      FROM oauth_access_tokens t WHERE token_hash = ${hashOAuthValue(first.access_token)}
    `;
    expect(accessRow).toHaveLength(1);
    expect(accessRow[0]?.token_hash).toBe(
      createHash("sha256").update(first.access_token).digest("hex"),
    );
    expect(accessRow[0]?.row_text).not.toContain(first.access_token);
    const refreshRow = await sql<{ token_hash: string; row_text: string }[]>`
      SELECT token_hash, row_to_json(t)::text AS row_text
      FROM oauth_refresh_tokens t WHERE token_hash = ${hashOAuthValue(first.refresh_token)}
    `;
    expect(refreshRow).toHaveLength(1);
    expect(refreshRow[0]?.row_text).not.toContain(first.refresh_token);

    // Expired code is rejected.
    const expiredPkce = pkcePair();
    const expiredCode = await authorizeCode({
      clientId,
      redirectUri: REDIRECT_EPHEMERAL,
      cookie: cookieA,
      verifier: expiredPkce.verifier,
      challenge: expiredPkce.challenge,
    });
    await sql`
      UPDATE oauth_authorization_codes SET expires_at = now() - interval '1 minute'
      WHERE code_hash = ${hashOAuthValue(expiredCode)}
    `;
    const expiredExchange = await postToken({
      grant_type: "authorization_code",
      client_id: clientId,
      code: expiredCode,
      redirect_uri: REDIRECT_EPHEMERAL,
      code_verifier: expiredPkce.verifier,
    });
    expect(await expiredExchange.json()).toMatchObject({ error: "invalid_grant" });

    const connectionInitial = (await listMcpConnectionsForUser(USER_A)).find(
      (connection) => connection.client_id === clientId,
    );
    expect(connectionInitial).toBeTruthy();
    const authorizedAt = connectionInitial?.authorized_at ?? "";

    // Refresh scope is restricted to snag:read; wrong client_id and expired refresh tokens fail.
    const badScope = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
      scope: "snag:write",
    });
    expect(badScope.status).toBe(400);
    expect(await badScope.json()).toMatchObject({ error: "invalid_scope" });

    const wrongRefreshClient = await postToken({
      grant_type: "refresh_token",
      client_id: clientBId,
      refresh_token: first.refresh_token,
    });
    expect(wrongRefreshClient.status).toBe(400);
    expect(await wrongRefreshClient.json()).toMatchObject({ error: "invalid_grant" });

    const expiredRefreshGrant = await freshGrant(clientId, REDIRECT_EPHEMERAL, cookieA);
    await sql`
      UPDATE oauth_refresh_tokens SET expires_at = now() - interval '1 minute'
      WHERE token_hash = ${hashOAuthValue(expiredRefreshGrant.refresh_token)}
    `;
    const expiredRefreshRes = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: expiredRefreshGrant.refresh_token,
    });
    expect(expiredRefreshRes.status).toBe(400);
    expect(await expiredRefreshRes.json()).toMatchObject({ error: "invalid_grant" });

    // RFC 8707 resource validation also applies to refresh_token grants.
    const badRefreshResource = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
      resource: "https://other.example.com/mcp",
    });
    expect(badRefreshResource.status).toBe(400);
    expect(await badRefreshResource.json()).toMatchObject({ error: "invalid_target" });

    const second = await refreshTokens(clientId, first.refresh_token, undefined, expectedResource);
    expect(second.access_token).not.toBe(first.access_token);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const connectionAfterRefresh = (await listMcpConnectionsForUser(USER_A)).find(
      (connection) => connection.client_id === clientId,
    );
    expect(connectionAfterRefresh?.authorized_at).toBe(authorizedAt);

    // Reuse of a rotated refresh token revokes the whole new token family too.
    const reusedRefresh = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
    });
    expect(reusedRefresh.status).toBe(400);
    expect(await reusedRefresh.json()).toMatchObject({ error: "invalid_grant" });
    const refreshAfterReuse = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: second.refresh_token,
    });
    expect(refreshAfterReuse.status).toBe(400);
    expect(await refreshAfterReuse.json()).toMatchObject({ error: "invalid_grant" });
    expect((await mcpPost(second.access_token)).status).toBe(401);
    expect((await mcpPost(first.access_token)).status).toBe(401);
    expect((await listMcpConnectionsForUser(USER_A)).some((c) => c.client_id === clientId)).toBe(
      false,
    );

    // A fresh authorization works again after reuse detection.
    const fresh = await freshGrant(clientId, REDIRECT_EPHEMERAL, cookieA);
    expect((await mcpInitialize(fresh.access_token)).status).toBe(200);

    // Revoking a refresh token revokes its paired access token (grant-wide).
    const revokeRefresh = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: fresh.refresh_token }).toString(),
    });
    expect(revokeRefresh.status).toBe(200);
    expect(revokeRefresh.headers.get("cache-control")).toBe("no-store");
    expect(await revokeRefresh.json()).toEqual({});
    expect((await mcpPost(fresh.access_token)).status).toBe(401);
    const refreshAfterTokenRevoke = await postToken({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: fresh.refresh_token,
    });
    expect(refreshAfterTokenRevoke.status).toBe(400);
    expect(await refreshAfterTokenRevoke.json()).toMatchObject({ error: "invalid_grant" });

    // Revoking with a foreign client_id is a no-op for access and refresh tokens.
    const pairB = await freshGrant(clientId, REDIRECT_EPHEMERAL, cookieA);
    const foreignRevoke = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: pairB.refresh_token,
        client_id: clientBId,
      }).toString(),
    });
    expect(foreignRevoke.status).toBe(200);
    expect((await mcpInitialize(pairB.access_token)).status).toBe(200);
    const rotatedB = await refreshTokens(clientId, pairB.refresh_token);
    expect(rotatedB.access_token).toBeTruthy();
    const foreignAccessRevoke = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token: rotatedB.access_token,
        client_id: clientBId,
      }).toString(),
    });
    expect(foreignAccessRevoke.status).toBe(200);
    expect((await mcpInitialize(rotatedB.access_token)).status).toBe(200);

    // Revoking only an access token leaves the refresh flow alive.
    const accessOnlyRevoke = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: rotatedB.access_token }).toString(),
    });
    expect(accessOnlyRevoke.status).toBe(200);
    expect((await mcpPost(rotatedB.access_token)).status).toBe(401);
    const afterAccessRevoke = await refreshTokens(clientId, rotatedB.refresh_token);
    expect((await mcpInitialize(afterAccessRevoke.access_token)).status).toBe(200);

    // Expired access token is rejected by /mcp with the OAuth challenge header.
    await sql`
      UPDATE oauth_access_tokens SET expires_at = now() - interval '1 minute'
      WHERE token_hash = ${hashOAuthValue(afterAccessRevoke.access_token)}
    `;
    const expiredMcp = await mcpPost(afterAccessRevoke.access_token);
    expect(expiredMcp.status).toBe(401);
    expect(expiredMcp.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`,
    );

    // Unknown/missing token revocation and 405 Allow headers.
    const unknownRevoke = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=not-a-real-token",
    });
    expect(unknownRevoke.status).toBe(200);
    expect(await unknownRevoke.json()).toEqual({});
    const missingRevoke = await callOAuth(revokeUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "",
    });
    expect(missingRevoke.status).toBe(400);
    const tokenEndpointGet = await callOAuth(new URL(`${APP_URL}/oauth/token`));
    expect(tokenEndpointGet.status).toBe(405);
    expect(tokenEndpointGet.headers.get("allow")).toBe("POST");
    const revokeEndpointGet = await callOAuth(revokeUrl);
    expect(revokeEndpointGet.status).toBe(405);
    expect(revokeEndpointGet.headers.get("allow")).toBe("POST");

    // Clean up remaining active tokens for this client before the access-only scenario.
    expect(await revokeMcpConnectionForUser(USER_A, clientId)).toBe(true);

    // A connection with only an active access token (refresh expired) stays visible and revocable.
    const accessOnly = await freshGrant(clientId, REDIRECT_EPHEMERAL, cookieA);
    await sql`
      UPDATE oauth_refresh_tokens SET expires_at = now() - interval '1 minute'
      WHERE token_hash = ${hashOAuthValue(accessOnly.refresh_token)}
    `;
    expect((await mcpInitialize(accessOnly.access_token)).status).toBe(200);
    const accessOnlyConnection = (await listMcpConnectionsForUser(USER_A)).find(
      (connection) => connection.client_id === clientId,
    );
    expect(accessOnlyConnection).toBeTruthy();
    expect(accessOnlyConnection?.expires_at).toBeNull();
    expect(accessOnlyConnection?.last_used_at).not.toBeNull();
    expect(await revokeMcpConnectionForUser(USER_A, clientId)).toBe(true);
    expect((await mcpPost(accessOnly.access_token)).status).toBe(401);
    expect((await listMcpConnectionsForUser(USER_A)).some((c) => c.client_id === clientId)).toBe(
      false,
    );
    // Owner revoke is idempotent: already-revoked own rows still return true.
    expect(await revokeMcpConnectionForUser(USER_A, clientId)).toBe(true);
  });

  it("authenticates /mcp and exposes only read-only tools", async () => {
    const missing = await mcpPost(null);
    expect(missing.status).toBe(401);
    expect(missing.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`,
    );
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(await missing.text()).not.toMatch(/revoked|expired|invalid token|database/i);

    for (const badToken of ["snag_oa_at_bogus", "not-a-token"]) {
      const denied = await mcpPost(badToken);
      expect(denied.status).toBe(401);
      expect(denied.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`,
      );
    }

    const forbidden = await mcpPost(accessA, { headers: { origin: "https://evil.example.com" } });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("cache-control")).toBe("no-store");

    for (const method of ["GET", "DELETE"]) {
      const response = await handleMcpRequest(
        new Request(`${APP_URL}/mcp`, { method }),
        new URL(`${APP_URL}/mcp`),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }

    const parseError = await mcpPost(accessA, { body: "{not json" });
    expect(parseError.status).toBe(400);
    expect(((await parseError.json()) as { error: { code: number } }).error.code).toBe(-32700);

    const tooLarge = await mcpPost(accessA, { body: "x".repeat(1024 * 1024 + 10) });
    expect(tooLarge.status).toBe(413);

    const initialize = await mcpPost(accessA, {
      headers: { origin: APP_URL },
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

    const listed = await mcpClientA.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);
    for (const tool of listed.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.description ?? "").toMatch(/read-only/i);
      const properties = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      expect("user_id" in properties).toBe(false);
    }
  });

  it("list_sessions and get_session only show the connected user's sessions", async () => {
    const all = await callTool(mcpClientA, "list_sessions");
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

    const oldest = await callTool(mcpClientA, "list_sessions", { order: "oldest", limit: 2 });
    expect((oldest.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA1,
      sessionA2,
    ]);
    expect(oldest.data?.["total"]).toBe(3);

    const paged = await callTool(mcpClientA, "list_sessions", { limit: 1, offset: 1 });
    expect((paged.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA2]);

    const ready = await callTool(mcpClientA, "list_sessions", { status: "ready" });
    expect((ready.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA1]);
    const processing = await callTool(mcpClientA, "list_sessions", { status: "processing" });
    expect((processing.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA3,
    ]);

    const search = await callTool(mcpClientA, "list_sessions", { query: "checkout" });
    expect((search.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionA1]);
    const literalPercent = await callTool(mcpClientA, "list_sessions", { query: "%" });
    expect((literalPercent.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA2,
    ]);
    const summarySearch = await callTool(mcpClientA, "list_sessions", { query: "Summary of" });
    expect((summarySearch.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([
      sessionA1,
    ]);

    const session = await callTool(mcpClientA, "get_session", { session_id: sessionA1 });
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

    const notOwned = await callTool(mcpClientB, "get_session", { session_id: sessionA1 });
    expect(notOwned.isError).toBe(true);
    expect(notOwned.text).toBe("Session not found");
    const missing = await callTool(mcpClientA, "get_session", {
      session_id: "99999999-9999-4999-8999-999999999999",
    });
    expect(missing.isError).toBe(true);
    expect(missing.text).toBe("Session not found");

    const listB = await callTool(mcpClientB, "list_sessions");
    expect(listB.data?.["total"]).toBe(1);
    expect((listB.data?.["sessions"] as { id: string }[]).map((s) => s.id)).toEqual([sessionB1]);
  });

  it("issues, sightings, questions, markers and transcript are owner-scoped and filterable", async () => {
    const issues = await callTool(mcpClientA, "get_issues", { session_id: sessionA1 });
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

    const filtered = await callTool(mcpClientA, "get_issues", {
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
    const percentIssues = await callTool(mcpClientA, "get_issues", { query: "%" });
    expect(percentIssues.data?.["total"]).toBe(0);
    const allIssuesB = await callTool(mcpClientB, "get_issues");
    expect(allIssuesB.data?.["total"]).toBe(1);
    const deniedIssues = await callTool(mcpClientB, "get_issues", { session_id: sessionA1 });
    expect(deniedIssues.isError).toBe(true);
    expect(deniedIssues.text).toBe("Session not found");
    const issuesBFiltered = await callTool(mcpClientB, "get_issues", { query: "pay" });
    expect(issuesBFiltered.data?.["total"]).toBe(0);

    const sightings = await callTool(mcpClientA, "get_sightings", { session_id: sessionA1 });
    expect(sightings.data?.["total"]).toBe(3);
    const sightingList = sightings.data?.["sightings"] as Record<string, unknown>[];
    expect(sightingList.map((s) => s["at_ms"])).toEqual([1500, 2500, 5100]);
    expect(sightingList.find((s) => s["at_ms"] === 2500)).toMatchObject({
      issue_id: issueA1,
      source: "picture",
      note: "seen again",
      screenshot_path: `${sessionA1}/shots/a.png`,
    });
    const byIssue = await callTool(mcpClientA, "get_sightings", { issue_id: issueA1 });
    expect(byIssue.data?.["total"]).toBe(2);
    const bySource = await callTool(mcpClientA, "get_sightings", {
      session_id: sessionA1,
      source: "picture",
    });
    expect(bySource.data?.["total"]).toBe(2);
    const deniedSightings = await callTool(mcpClientB, "get_sightings", { session_id: sessionA1 });
    expect(deniedSightings.isError).toBe(true);
    expect(deniedSightings.text).toBe("Session not found");
    const deniedIssue = await callTool(mcpClientB, "get_sightings", { issue_id: issueA1 });
    expect(deniedIssue.isError).toBe(true);
    expect(deniedIssue.text).toBe("Issue not found");
    const sightingsB = await callTool(mcpClientB, "get_sightings", {});
    expect(sightingsB.data?.["total"]).toBe(1);

    const questions = await callTool(mcpClientA, "get_questions", { session_id: sessionA1 });
    expect(questions.data?.["total"]).toBe(2);
    const openQuestions = await callTool(mcpClientA, "get_questions", {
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
    const deniedQuestions = await callTool(mcpClientB, "get_questions", { session_id: sessionA1 });
    expect(deniedQuestions.isError).toBe(true);
    expect(deniedQuestions.text).toBe("Session not found");

    const markers = await callTool(mcpClientA, "get_markers", { session_id: sessionA1 });
    expect(markers.data?.["total"]).toBe(2);
    expect((markers.data?.["markers"] as { at_ms: number }[]).map((m) => m.at_ms)).toEqual([
      1000, 4000,
    ]);
    const deniedMarkers = await callTool(mcpClientB, "get_markers", { session_id: sessionA1 });
    expect(deniedMarkers.isError).toBe(true);
    expect(deniedMarkers.text).toBe("Session not found");

    const transcript = await callTool(mcpClientA, "get_transcript", { session_id: sessionA1 });
    expect(transcript.data?.["total"]).toBe(3);
    expect(transcript.data?.["truncated"]).toBe(false);
    expect(
      (transcript.data?.["segments"] as { start_ms: number }[]).map((s) => s.start_ms),
    ).toEqual([0, 1000, 2000]);
    const searchTranscript = await callTool(mcpClientA, "get_transcript", {
      session_id: sessionA1,
      query: "pay",
    });
    expect(searchTranscript.data?.["total"]).toBe(1);
    expect((searchTranscript.data?.["segments"] as { text: string }[])[0]?.text).toBe(
      "Click the pay button",
    );
    const ranged = await callTool(mcpClientA, "get_transcript", {
      session_id: sessionA1,
      start_ms: 1500,
      end_ms: 2500,
    });
    expect((ranged.data?.["segments"] as { start_ms: number }[]).map((s) => s.start_ms)).toEqual([
      1000, 2000,
    ]);
    const pagedTranscript = await callTool(mcpClientA, "get_transcript", {
      session_id: sessionA1,
      limit: 1,
      offset: 2,
    });
    expect(pagedTranscript.data?.["total"]).toBe(3);
    expect(pagedTranscript.data?.["truncated"]).toBe(false);
    const truncated = await callTool(mcpClientA, "get_transcript", {
      session_id: sessionA1,
      limit: 1,
    });
    expect(truncated.data?.["truncated"]).toBe(true);
    const deniedTranscript = await callTool(mcpClientB, "get_transcript", {
      session_id: sessionA1,
    });
    expect(deniedTranscript.isError).toBe(true);
    expect(deniedTranscript.text).toBe("Session not found");
  });

  it("returns signed media URLs and owner-only screenshots with strict path handling", async () => {
    const media = await callTool(mcpClientA, "get_media", { session_id: sessionA1 });
    expect(media.isError).toBe(false);
    const files = media.data?.["media"] as Record<string, unknown>[];
    expect(files).toHaveLength(1);
    const mediaPath = `${sessionA1}/media/video.webm`;
    const mediaFile = files[0] as { path: string; url: string };
    expect(mediaFile).toMatchObject({
      track: "screen",
      kind: "video",
      label: "Screen",
      path: mediaPath,
      mime_type: "video/webm",
      size_bytes: 11,
      duration_ms: 42000,
    });
    const signedUrl = new URL(mediaFile.url);
    expect(signedUrl.origin).toBe(APP_URL);
    expect(signedUrl.pathname).toBe(`/api/files/${mediaPath}`);
    expect(signedUrl.searchParams.get("expires")).toMatch(/^\d+$/);
    expect(signedUrl.searchParams.get("sig")).toMatch(/^[A-Za-z0-9_-]+$/);
    signedMediaUrlA = mediaFile.url;
    expect(JSON.stringify(media.data)).not.toContain(recordings);
    expect(JSON.stringify(media.data)).not.toContain(USER_A);

    const uppercaseMedia = await callTool(mcpClientA, "get_media", {
      session_id: sessionA1.toUpperCase(),
    });
    expect(uppercaseMedia.isError).toBe(false);
    const uppercaseFiles = uppercaseMedia.data?.["media"] as Record<string, unknown>[];
    expect(uppercaseFiles[0]).toMatchObject({
      path: mediaPath,
      url: expect.stringContaining(`${APP_URL}/api/files/${mediaPath}?expires=`),
    });
    const deniedMedia = await callTool(mcpClientB, "get_media", { session_id: sessionA1 });
    expect(deniedMedia.isError).toBe(true);
    expect(deniedMedia.text).toBe("Session not found");
    expect(deniedMedia.text).not.toContain("/api/files/");
    const deniedUppercaseMedia = await callTool(mcpClientB, "get_media", {
      session_id: sessionA1.toUpperCase(),
    });
    expect(deniedUppercaseMedia.isError).toBe(true);
    expect(deniedUppercaseMedia.text).toBe("Session not found");

    const shot = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/a.png`,
    });
    expect(shot.isError).toBe(false);
    const image = (shot.content as { type: string; data?: string; mimeType?: string }[]).find(
      (item) => item.type === "image",
    );
    expect(image?.mimeType).toBe("image/png");
    expect(image?.data).toBe(Buffer.from("png-bytes").toString("base64"));
    expect(shot.text).toContain("Screenshot a.png");
    expect(shot.text).not.toContain(recordings);

    const uppercaseShot = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1.toUpperCase()}/shots/a.png`,
    });
    expect(uppercaseShot.isError).toBe(false);
    const uppercaseImage = (
      uppercaseShot.content as { type: string; data?: string; mimeType?: string }[]
    ).find((item) => item.type === "image");
    expect(uppercaseImage?.mimeType).toBe("image/png");
    expect(uppercaseImage?.data).toBe(Buffer.from("png-bytes").toString("base64"));

    const deniedShot = await callTool(mcpClientB, "get_screenshot", {
      path: `${sessionA1}/shots/a.png`,
    });
    expect(deniedShot.isError).toBe(true);
    expect(deniedShot.text).toBe("Not found");
    const deniedUppercaseShot = await callTool(mcpClientB, "get_screenshot", {
      path: `${sessionA1.toUpperCase()}/shots/a.png`,
    });
    expect(deniedUppercaseShot.isError).toBe(true);
    expect(deniedUppercaseShot.text).toBe("Not found");
    expect(deniedUppercaseShot.text).not.toContain("/api/files/");
    const symlinkShot = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/link.png`,
    });
    expect(symlinkShot.isError).toBe(true);
    expect(symlinkShot.text).toBe("Not found");
    const wrongCaseFolder = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/SHOTS/a.png`,
    });
    expect(wrongCaseFolder.isError).toBe(true);
    expect(wrongCaseFolder.text).toBe("Not found");
    const missingShot = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/missing.png`,
    });
    expect(missingShot.isError).toBe(true);
    expect(missingShot.text).toBe("Not found");
    const wrongFolder = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/media/video.webm`,
    });
    expect(wrongFolder.isError).toBe(true);
    expect(wrongFolder.text).toBe("Not found");
    const traversal = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/../media/video.webm`,
    });
    expect(traversal.isError).toBe(true);
    expect(traversal.text).toBe("Not found");

    const big = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/big.png`,
    });
    expect(big.isError).toBe(true);
    expect(big.text).toContain(`${APP_URL}/api/files/${sessionA1}/shots/big.png?expires=`);
    expect(big.text).toMatch(/4 MiB/);
    expect((big.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);

    const doc = await callTool(mcpClientA, "get_screenshot", {
      path: `${sessionA1}/shots/doc.pdf`,
    });
    expect(doc.isError).toBe(true);
    expect(doc.text).toContain(`${APP_URL}/api/files/${sessionA1}/shots/doc.pdf?expires=`);
    expect(doc.text).toMatch(/cannot be returned as an image/);
    expect((doc.content as { type: string }[]).some((item) => item.type === "image")).toBe(false);
    const docUrl = /https?:\/\/\S+/.exec(doc.text)?.[0] ?? "";
    expect(docUrl).toContain(`/api/files/${sessionA1}/shots/doc.pdf?expires=`);
    const fetchedDoc = await handleFileApi(new Request(docUrl), new URL(docUrl));
    expect(fetchedDoc.status).toBe(200);
    expect(await fetchedDoc.text()).toBe("pdf-bytes");
  });

  it("serves /api/files with OAuth bearer tokens and short-lived signed URLs, read-only", async () => {
    const writeUrl = new URL(`${APP_URL}/api/files/${sessionA1}/shots/write.png`);
    const upload = await handleFileApi(
      new Request(writeUrl, {
        method: "PUT",
        headers: { cookie: cookieA },
        body: "jpeg-data",
      }),
      writeUrl,
    );
    expect(upload.status).toBe(200);

    const bearerGet = await handleFileApi(
      new Request(writeUrl, { headers: { authorization: `Bearer ${accessA}` } }),
      writeUrl,
    );
    expect(bearerGet.status).toBe(200);
    expect(await bearerGet.text()).toBe("jpeg-data");

    const bearerHead = await handleFileApi(
      new Request(writeUrl, { method: "HEAD", headers: { authorization: `Bearer ${accessA}` } }),
      writeUrl,
    );
    expect(bearerHead.status).toBe(200);
    expect(await bearerHead.text()).toBe("");

    const otherToken = await handleFileApi(
      new Request(writeUrl, { headers: { authorization: `Bearer ${accessB}` } }),
      writeUrl,
    );
    expect(otherToken.status).toBe(404);
    expect(await otherToken.text()).toBe("Not found");

    const noAuth = await handleFileApi(new Request(writeUrl), writeUrl);
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource"`,
    );
    const badToken = await handleFileApi(
      new Request(writeUrl, { headers: { authorization: "Bearer snag_oa_at_nope" } }),
      writeUrl,
    );
    expect(badToken.status).toBe(401);
    expect(badToken.headers.get("www-authenticate")).toContain("resource_metadata=");

    const tokenPut = await handleFileApi(
      new Request(writeUrl, {
        method: "PUT",
        headers: { authorization: `Bearer ${accessA}` },
        body: "hacked",
      }),
      writeUrl,
    );
    expect(tokenPut.status).toBe(403);
    const tokenDelete = await handleFileApi(
      new Request(writeUrl, {
        method: "DELETE",
        headers: { authorization: `Bearer ${accessA}` },
      }),
      writeUrl,
    );
    expect(tokenDelete.status).toBe(403);
    const unchanged = await handleFileApi(
      new Request(writeUrl, { headers: { cookie: cookieA } }),
      writeUrl,
    );
    expect(await unchanged.text()).toBe("jpeg-data");

    // Short-lived signed URL works for GET/HEAD without cookie/bearer.
    expect(signedMediaUrlA).not.toBe("");
    const signedGet = await handleFileApi(new Request(signedMediaUrlA), new URL(signedMediaUrlA));
    expect(signedGet.status).toBe(200);
    expect(await signedGet.text()).toBe("hello world");
    const signedHead = await handleFileApi(
      new Request(signedMediaUrlA, { method: "HEAD" }),
      new URL(signedMediaUrlA),
    );
    expect(signedHead.status).toBe(200);
    expect(await signedHead.text()).toBe("");

    // Tampered path, tampered expiry/signature and expired signature all get 401.
    const mediaPath = `${sessionA1}/media/video.webm`;
    const tamperedPath = new URL(signedMediaUrlA);
    tamperedPath.pathname = `/api/files/${sessionA1}/shots/a.png`;
    expect((await handleFileApi(new Request(tamperedPath), tamperedPath)).status).toBe(401);

    const tamperedExpiry = new URL(signedMediaUrlA);
    tamperedExpiry.searchParams.set(
      "expires",
      String(Number(tamperedExpiry.searchParams.get("expires")) + 1),
    );
    expect((await handleFileApi(new Request(tamperedExpiry), tamperedExpiry)).status).toBe(401);

    const tamperedSig = new URL(signedMediaUrlA);
    tamperedSig.searchParams.set("sig", `${tamperedSig.searchParams.get("sig")}x`);
    expect((await handleFileApi(new Request(tamperedSig), tamperedSig)).status).toBe(401);

    const expired = signFileUrl(mediaPath, Date.now() - 2 * 60 * 60 * 1000);
    const expiredUrl = new URL(
      `${APP_URL}/api/files/${mediaPath}?expires=${expired.expires}&sig=${expired.sig}`,
    );
    expect((await handleFileApi(new Request(expiredUrl), expiredUrl)).status).toBe(401);

    // Signed URL never authorizes writes; the file stays intact.
    const signedPut = await handleFileApi(
      new Request(signedMediaUrlA, { method: "PUT", body: "hacked" }),
      new URL(signedMediaUrlA),
    );
    expect(signedPut.status).toBe(403);
    const signedDelete = await handleFileApi(
      new Request(signedMediaUrlA, { method: "DELETE" }),
      new URL(signedMediaUrlA),
    );
    expect(signedDelete.status).toBe(403);
    const afterSignedWrites = await handleFileApi(
      new Request(signedMediaUrlA),
      new URL(signedMediaUrlA),
    );
    expect(await afterSignedWrites.text()).toBe("hello world");

    // TUS uploads remain cookie-only.
    const tusWithToken = await handleTusRequest(
      new Request(`${APP_URL}/files`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessA}`,
          "Tus-Resumable": "1.0.0",
          "Upload-Length": "4",
          "Upload-Metadata": `objectName ${Buffer.from(`${sessionA1}/media/other.webm`).toString("base64")}`,
        },
      }),
    );
    expect(tusWithToken.status).toBe(401);
  });

  it("lists and revokes OAuth app connections scoped per user", async () => {
    const connectionsA = await listMcpConnectionsForUser(USER_A);
    const connectionA = connectionsA.find((connection) => connection.client_id === clientAId);
    expect(connectionA).toBeTruthy();
    expect(connectionA).toMatchObject({
      client_id: clientAId,
      client_name: "Claude Desktop",
    });
    expect(connectionA?.last_used_at).not.toBeNull();
    expect(connectionA?.expires_at).toBeTruthy();
    expect(Number.isNaN(Date.parse(connectionA?.authorized_at ?? ""))).toBe(false);
    expect(Number.isNaN(Date.parse(connectionA?.expires_at ?? ""))).toBe(false);
    expect(connectionsA.some((connection) => connection.client_id === clientBId)).toBe(false);
    expect(JSON.stringify(connectionsA)).not.toContain(accessA);
    expect(JSON.stringify(connectionsA)).not.toContain(refreshA);
    expect(JSON.stringify(connectionsA)).not.toContain(hashOAuthValue(accessA));
    expect(JSON.stringify(connectionsA)).not.toContain("token_hash");

    const connectionsB = await listMcpConnectionsForUser(USER_B);
    expect(connectionsB.map((connection) => connection.client_id)).toContain(clientBId);
    expect(connectionsB.some((connection) => connection.client_id === clientAId)).toBe(false);

    // A cannot revoke B's connection; B's tokens stay valid.
    expect(await revokeMcpConnectionForUser(USER_A, clientBId)).toBe(false);
    expect(await authenticateOAuthAccessToken(accessB)).not.toBeNull();

    // A revokes its own connection; owner revoke is idempotent and leaves B untouched.
    expect(await revokeMcpConnectionForUser(USER_A, clientAId)).toBe(true);
    expect(await authenticateOAuthAccessToken(accessA)).toBeNull();
    expect((await mcpPost(accessA)).status).toBe(401);
    expect(await listMcpConnectionsForUser(USER_A)).toEqual([]);
    expect(await revokeMcpConnectionForUser(USER_A, clientAId)).toBe(true);
    expect(await revokeMcpConnectionForUser(USER_A, clientBId)).toBe(false);
    expect(await authenticateOAuthAccessToken(accessB)).not.toBeNull();
    expect((await listMcpConnectionsForUser(USER_B)).some((c) => c.client_id === clientBId)).toBe(
      true,
    );

    // B revokes its own connection: access + refresh tokens stop working; idempotent after.
    expect(await revokeMcpConnectionForUser(USER_B, clientBId)).toBe(true);
    expect(await authenticateOAuthAccessToken(accessB)).toBeNull();
    expect((await mcpPost(accessB)).status).toBe(401);
    const refreshAfterBRevoke = await postToken({
      grant_type: "refresh_token",
      client_id: clientBId,
      refresh_token: refreshB,
    });
    expect(refreshAfterBRevoke.status).toBe(400);
    expect(await refreshAfterBRevoke.json()).toMatchObject({ error: "invalid_grant" });
    expect(await listMcpConnectionsForUser(USER_B)).toEqual([]);
    expect(await revokeMcpConnectionForUser(USER_B, clientBId)).toBe(true);
    expect(await revokeMcpConnectionForUser(USER_A, clientBId)).toBe(false);
  });

  it("serializes concurrent revoke and refresh so no live token remains", async () => {
    const client = await registerClient("Race Client", [REDIRECT_RACE]);
    const clientId = client.client_id;
    const revokeUrl = new URL(`${APP_URL}/oauth/revoke`);

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const grant = await freshGrant(clientId, REDIRECT_RACE, cookieA);
      const useTokenRevoke = attempt % 2 === 0;
      const revokePromise: Promise<unknown> = useTokenRevoke
        ? callOAuth(revokeUrl, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: grant.refresh_token,
              client_id: clientId,
            }).toString(),
          }).then((response) => response.status)
        : revokeMcpConnectionForUser(USER_A, clientId);
      const refreshPromise = postToken({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: grant.refresh_token,
      });
      const [revokeResult, refreshRes] = await Promise.all([revokePromise, refreshPromise]);
      if (useTokenRevoke) expect(revokeResult).toBe(200);
      else expect(revokeResult).toBe(true);
      expect([200, 400]).toContain(refreshRes.status);
      if (refreshRes.status === 200) {
        const refreshed = (await refreshRes.json()) as TokenResponse;
        expect((await mcpPost(refreshed.access_token)).status).toBe(401);
        const retryRefresh = await postToken({
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: refreshed.refresh_token,
        });
        expect(retryRefresh.status).toBe(400);
        expect(await retryRefresh.json()).toMatchObject({ error: "invalid_grant" });
      } else {
        expect(await refreshRes.json()).toMatchObject({ error: "invalid_grant" });
      }
      expect((await mcpPost(grant.access_token)).status).toBe(401);
      expect(await activeTokenCount(USER_A, clientId)).toBe(0);
    }
  });

  it("caps dynamic client registration, prunes old unused clients and frees slots", async () => {
    const sql = await getSql();
    const existing = await sql<{ total: number }[]>`
      SELECT count(*)::int AS total FROM oauth_clients
    `;
    const need = MAX_OAUTH_CLIENTS - (existing[0]?.total ?? 0);
    expect(need).toBeGreaterThan(0);
    const seededIds: string[] = [];
    for (let index = 0; index < need; index += 1) {
      const id = `snag_oauth_seed_${suffix}_${index}`;
      seededIds.push(id);
      await sql`
        INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
        VALUES (${id}, 'Seed Client', ${sql.json(["https://seed.example.com/cb"])})
      `;
    }
    registeredClientIds.push(...seededIds);
    try {
      const registerUrl = new URL(`${APP_URL}/oauth/register`);
      const over = await callOAuth(registerUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Over Limit",
          redirect_uris: ["https://limit.example.com/cb"],
        }),
      });
      expect(over.status).toBe(429);
      expect(over.headers.get("retry-after")).toBeTruthy();
      expect(over.headers.get("cache-control")).toBe("no-store");
      expect(await over.json()).toMatchObject({ error: "temporarily_unavailable" });
      const capped = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total FROM oauth_clients
      `;
      expect(capped[0]?.total).toBe(MAX_OAUTH_CLIENTS);

      // Age one unused seeded client past one hour; registration prunes it and frees a slot.
      await sql`
        UPDATE oauth_clients SET created_at = now() - interval '2 hours'
        WHERE client_id = ${seededIds[0]!}
      `;
      const accepted = await registerClient("After Prune", ["https://after-prune.example.com/cb"]);
      expect(accepted.client_id).toBeTruthy();
      const pruned = await sql<{ client_id: string }[]>`
        SELECT client_id FROM oauth_clients WHERE client_id = ${seededIds[0]!}
      `;
      expect(pruned).toHaveLength(0);
    } finally {
      await sql`DELETE FROM oauth_clients WHERE client_id IN ${sql(seededIds)}`;
    }
  });

  it("prunes only old unused clients and expired/revoked OAuth rows", async () => {
    const sql = await getSql();
    const prefix = `snag_oauth_prune_${suffix}`;
    const seededIds = [
      `${prefix}_old_unused`,
      `${prefix}_recent_unused`,
      `${prefix}_old_referenced`,
      `${prefix}_recent_code`,
      `${prefix}_recent_code_keep`,
      `${prefix}_old_active_code`,
      `${prefix}_tokens`,
    ];
    registeredClientIds.push(...seededIds);
    const oldUnused = seededIds[0]!;
    const recentUnused = seededIds[1]!;
    const oldReferenced = seededIds[2]!;
    const recentCode = seededIds[3]!;
    const recentCodeKeep = seededIds[4]!;
    const oldActiveCode = seededIds[5]!;
    const tokenClient = seededIds[6]!;
    try {
      for (const id of seededIds) {
        await sql`
          INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
          VALUES (${id}, 'Prune Client', ${sql.json(["https://prune.example.com/cb"])})
        `;
      }
      await sql`
        UPDATE oauth_clients
        SET created_at = CASE
          WHEN client_id IN (${oldUnused}, ${oldReferenced}, ${oldActiveCode})
            THEN now() - interval '2 days'
          WHEN client_id = ${recentUnused} THEN now() - interval '2 hours'
          ELSE now()
        END
      `;
      const nowMs = Date.now();
      const dayMs = 24 * 60 * 60 * 1000;
      const insertCode = async (id: string, codeHash: string, expiresAt: Date) => {
        await sql`
          INSERT INTO oauth_authorization_codes (
            code_hash, client_id, user_id, redirect_uri, code_challenge, scope, expires_at
          ) VALUES (
            ${codeHash}, ${id}, ${USER_A}, 'https://prune.example.com/cb',
            ${"a".repeat(43)}, 'snag:read', ${expiresAt}
          )
        `;
      };
      await insertCode(recentCode, `${prefix}_code_old_expired`, new Date(nowMs - 2 * dayMs));
      await insertCode(
        recentCodeKeep,
        `${prefix}_code_recent_expired`,
        new Date(nowMs - 60 * 60 * 1000),
      );
      await insertCode(oldActiveCode, `${prefix}_code_active`, new Date(nowMs + 4 * 60 * 1000));

      const insertAccess = async (
        tokenHash: string,
        expiresAt: Date,
        revokedAt: Date | null = null,
      ) => {
        await sql`
          INSERT INTO oauth_access_tokens (
            token_hash, client_id, user_id, scope, expires_at, revoked_at
          ) VALUES (
            ${tokenHash}, ${tokenClient}, ${USER_A}, 'snag:read', ${expiresAt}, ${revokedAt}
          )
        `;
      };
      const insertRefresh = async (
        tokenHash: string,
        clientId: string,
        expiresAt: Date,
        revokedAt: Date | null = null,
      ) => {
        await sql`
          INSERT INTO oauth_refresh_tokens (
            token_hash, client_id, user_id, scope, expires_at, revoked_at
          ) VALUES (
            ${tokenHash}, ${clientId}, ${USER_A}, 'snag:read', ${expiresAt}, ${revokedAt}
          )
        `;
      };
      await insertAccess(`${prefix}_access_old_expired`, new Date(nowMs - 31 * dayMs));
      await insertAccess(`${prefix}_access_recent_expired`, new Date(nowMs - 29 * dayMs));
      await insertAccess(`${prefix}_access_active`, new Date(nowMs + 60 * 60 * 1000));
      await insertRefresh(
        `${prefix}_refresh_old_expired`,
        tokenClient,
        new Date(nowMs - 31 * dayMs),
      );
      await insertRefresh(
        `${prefix}_refresh_recent_expired`,
        tokenClient,
        new Date(nowMs - 29 * dayMs),
      );
      await insertRefresh(
        `${prefix}_refresh_old_revoked`,
        tokenClient,
        new Date(nowMs + dayMs),
        new Date(nowMs - 31 * dayMs),
      );
      await insertRefresh(
        `${prefix}_refresh_recent_revoked`,
        tokenClient,
        new Date(nowMs + dayMs),
        new Date(nowMs - 29 * dayMs),
      );
      await insertRefresh(`${prefix}_refresh_active`, oldReferenced, new Date(nowMs + dayMs));

      const result = await pruneOAuthData();
      expect(result.codes).toBeGreaterThanOrEqual(1);
      expect(result.accessTokens).toBeGreaterThanOrEqual(1);
      expect(result.refreshTokens).toBeGreaterThanOrEqual(2);
      expect(result.clients).toBeGreaterThanOrEqual(1);

      const clients = await sql<{ client_id: string }[]>`
        SELECT client_id FROM oauth_clients WHERE client_id IN ${sql(seededIds)}
      `;
      const remainingClients = clients.map((row) => row.client_id).sort();
      expect(remainingClients).not.toContain(oldUnused);
      // Active code keeps its old client; active refresh keeps oldReferenced; recent clients stay.
      expect(remainingClients).toContain(recentUnused);
      expect(remainingClients).toContain(oldReferenced);
      expect(remainingClients).toContain(recentCode);
      expect(remainingClients).toContain(recentCodeKeep);
      expect(remainingClients).toContain(oldActiveCode);
      expect(remainingClients).toContain(tokenClient);

      const codes = await sql<{ code_hash: string }[]>`
        SELECT code_hash FROM oauth_authorization_codes
        WHERE client_id IN ${sql(seededIds)}
      `;
      const remainingCodes = codes.map((row) => row.code_hash);
      expect(remainingCodes).not.toContain(`${prefix}_code_old_expired`);
      expect(remainingCodes).toContain(`${prefix}_code_recent_expired`);
      expect(remainingCodes).toContain(`${prefix}_code_active`);

      const accessHashes = await sql<{ token_hash: string }[]>`
        SELECT token_hash FROM oauth_access_tokens WHERE client_id = ${tokenClient}
      `;
      const remainingAccess = accessHashes.map((row) => row.token_hash);
      expect(remainingAccess).not.toContain(`${prefix}_access_old_expired`);
      expect(remainingAccess).toContain(`${prefix}_access_recent_expired`);
      expect(remainingAccess).toContain(`${prefix}_access_active`);

      const refreshHashes = await sql<{ token_hash: string }[]>`
        SELECT token_hash FROM oauth_refresh_tokens
        WHERE client_id IN (${tokenClient}, ${oldReferenced})
      `;
      const remainingRefresh = refreshHashes.map((row) => row.token_hash);
      expect(remainingRefresh).not.toContain(`${prefix}_refresh_old_expired`);
      expect(remainingRefresh).not.toContain(`${prefix}_refresh_old_revoked`);
      expect(remainingRefresh).toContain(`${prefix}_refresh_recent_expired`);
      expect(remainingRefresh).toContain(`${prefix}_refresh_recent_revoked`);
      expect(remainingRefresh).toContain(`${prefix}_refresh_active`);
    } finally {
      await sql`DELETE FROM oauth_clients WHERE client_id IN ${sql(seededIds)}`;
    }
  });

  it("never leaks configured secrets, hashes, tokens or other users' data", () => {
    const allOutputs = recorded.join("\n");
    expect(allOutputs).not.toContain(DEEPSEEK_SECRET);
    expect(allOutputs).not.toContain(APP_ENCRYPTION_SECRET);
    expect(allOutputs).not.toContain(TRACKER_ENCRYPTED_FIXTURE);
    expect(allOutputs).not.toContain(hashOAuthValue(accessA));
    expect(allOutputs).not.toContain(hashOAuthValue(accessB));
    expect(allOutputs).not.toContain(accessA);
    expect(allOutputs).not.toContain(accessB);
    expect(allOutputs).not.toContain(refreshA);
    expect(allOutputs).not.toContain(refreshB);
    expect(allOutputs).not.toContain("encrypted_key");
    expect(allOutputs).not.toContain("token_hash");
    expect(allOutputs).not.toContain(recordings);
    expect(allOutputs).not.toContain(USER_A);
    expect(allOutputs).not.toContain(USER_B);
  });
});
