import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { appUrl } from "./auth.server";
import { ISSUE_TYPES, SEVERITIES } from "./domain";
import {
  ToolError,
  getIssuesForMcp,
  getMarkersForMcp,
  getMediaForMcp,
  getQuestionsForMcp,
  getScreenshotForMcp,
  getSessionForMcp,
  getSightingsForMcp,
  getTranscriptForMcp,
  listSessionsForMcp,
} from "./mcp-data.server";
import {
  OAUTH_SCOPE,
  authenticateOAuthAccessToken,
  bearerChallenge,
  parseBearerHeader,
  publicBaseUrl,
} from "./oauth.server";

export const MAX_MCP_BODY_BYTES = 1024 * 1024;

/* ---------- input schemas (read-only; user identity comes only from the bearer token) ---------- */

const uuid = () => z.uuid().transform((value) => value.toLowerCase());

export const listSessionsInput = z.object({
  query: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Literal text to search in session title, brief and summary."),
  status: z.enum(["recording", "processing", "ready"]).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).default(0),
  order: z.enum(["newest", "oldest"]).default("newest"),
});

export const getSessionInput = z.object({
  session_id: uuid().describe("Session UUID."),
});

export const getIssuesInput = z.object({
  session_id: uuid().optional().describe("Restrict to one session (UUID)."),
  status: z.enum(["open", "dismissed", "merged"]).optional(),
  type: z.enum(ISSUE_TYPES).optional(),
  severity: z.enum(SEVERITIES).optional(),
  query: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe(
      "Literal text matched in title, description, steps, expected, actual, notes and quote.",
    ),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export const getSightingsInput = z.object({
  session_id: uuid().optional().describe("Restrict to one session (UUID)."),
  issue_id: uuid().optional().describe("Restrict to one issue (UUID)."),
  source: z.enum(["user", "speech", "picture"]).optional(),
  limit: z.number().int().min(1).max(200).default(100),
  offset: z.number().int().min(0).default(0),
});

export const getQuestionsInput = z.object({
  session_id: uuid().describe("Session UUID."),
  status: z.enum(["open", "skipped", "yes", "no"]).optional(),
  limit: z.number().int().min(1).max(200).default(100),
  offset: z.number().int().min(0).default(0),
});

export const getMarkersInput = z.object({
  session_id: uuid().describe("Session UUID."),
  limit: z.number().int().min(1).max(200).default(200),
  offset: z.number().int().min(0).default(0),
});

export const getTranscriptInput = z.object({
  session_id: uuid().describe("Session UUID."),
  query: z.string().trim().max(200).optional().describe("Literal text to search in segment text."),
  start_ms: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .optional()
    .describe("Only segments overlapping at or after this millisecond."),
  end_ms: z
    .number()
    .int()
    .min(0)
    .max(2_147_483_647)
    .optional()
    .describe("Only segments overlapping at or before this millisecond."),
  limit: z.number().int().min(1).max(500).default(200),
  offset: z.number().int().min(0).default(0),
});

export const getMediaInput = z.object({
  session_id: uuid().describe("Session UUID."),
});

export const getScreenshotInput = z.object({
  path: z
    .string()
    .min(1)
    .max(300)
    .describe(
      "Screenshot path as <sessionId>/shots/<filename> (from issues, sightings or questions).",
    ),
});

export const MCP_TOOL_INPUT_SCHEMAS = {
  list_sessions: listSessionsInput,
  get_session: getSessionInput,
  get_issues: getIssuesInput,
  get_sightings: getSightingsInput,
  get_questions: getQuestionsInput,
  get_markers: getMarkersInput,
  get_transcript: getTranscriptInput,
  get_media: getMediaInput,
  get_screenshot: getScreenshotInput,
} as const;

export const MCP_TOOL_NAMES = Object.keys(
  MCP_TOOL_INPUT_SCHEMAS,
) as (keyof typeof MCP_TOOL_INPUT_SCHEMAS)[];

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const COMMON_NOTE =
  "Read-only. All data is scoped to the user who authorized this MCP connection. IDs are UUIDs. Fields ending in _ms are milliseconds; created_at/updated_at are ISO 8601 strings.";

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function safeLogMessage(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return message.slice(0, 300);
}

async function runTool(name: string, run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ToolError) return toolError(error.message);
    console.error(`[mcp] tool ${name} failed: ${safeLogMessage(error)}`);
    return toolError("Something went wrong while reading Snag data.");
  }
}

function jsonToolResult(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

/** Builds the per-request MCP server whose tools are bound to one authenticated user id. */
export function createMcpServerForUser(userId: string, baseUrl: string): McpServer {
  const server = new McpServer({ name: "snag", version: "1.0.0" });

  server.registerTool(
    "list_sessions",
    {
      title: "List QA sessions",
      description: `List sessions owned by the connected user, newest first by default. Search title, brief and summary, filter by status, and page with limit/offset. Returns total plus sessions with id, title, brief, status, surface, language, duration_ms, summary, open_issues, issue_count, created_at and updated_at. ${COMMON_NOTE}`,
      inputSchema: listSessionsInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("list_sessions", async () =>
        jsonToolResult(
          await listSessionsForMcp(userId, {
            query: args.query,
            status: args.status,
            limit: args.limit,
            offset: args.offset,
            order: args.order,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_session",
    {
      title: "Get one session",
      description: `Get one session owned by the connected user: metadata, summary, AI usage (ai_checks, ai_input_tokens, ai_output_tokens, ai_speech_ms, ai_cost_usd) and counts of issues, open issues, sightings, questions, markers, transcript segments and media. Returns a tool error "Session not found" when missing or owned by someone else. ${COMMON_NOTE}`,
      inputSchema: getSessionInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_session", async () =>
        jsonToolResult(await getSessionForMcp(userId, args.session_id)),
      ),
  );

  server.registerTool(
    "get_issues",
    {
      title: "List issues",
      description: `List issues across the connected user's sessions, or in one session when session_id is given. Filter by status (open/dismissed/merged), type, severity or a literal text query. Returns total and issues with session_title, description, steps, expected, actual, notes, source, confidence, at_ms, region, screenshot_path, quote and nested sightings. ${COMMON_NOTE}`,
      inputSchema: getIssuesInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_issues", async () =>
        jsonToolResult(
          await getIssuesForMcp(userId, {
            session_id: args.session_id,
            status: args.status,
            type: args.type,
            severity: args.severity,
            query: args.query,
            limit: args.limit,
            offset: args.offset,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_sightings",
    {
      title: "List issue sightings",
      description: `List sightings (moments where an issue was mentioned or seen) across the connected user's sessions, or filtered by session_id / issue_id / source. Returns total and sightings with id, session_id, issue_id, source, at_ms, quote, note, region, screenshot_path and created_at. Non-owned session_id/issue_id returns a safe "not found" tool error. ${COMMON_NOTE}`,
      inputSchema: getSightingsInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_sightings", async () =>
        jsonToolResult(
          await getSightingsForMcp(userId, {
            session_id: args.session_id,
            issue_id: args.issue_id,
            source: args.source,
            limit: args.limit,
            offset: args.offset,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_questions",
    {
      title: "List session questions",
      description: `List AI confirmation questions for one session owned by the connected user, optionally filtered by status (open/skipped/yes/no). Returns total and questions with question, candidate, at_ms, region, screenshot_path, status, answer, issue_id and created_at. ${COMMON_NOTE}`,
      inputSchema: getQuestionsInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_questions", async () =>
        jsonToolResult(
          await getQuestionsForMcp(userId, {
            session_id: args.session_id,
            status: args.status,
            limit: args.limit,
            offset: args.offset,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_markers",
    {
      title: "List session markers",
      description: `List timeline markers for one session owned by the connected user. Returns total and markers with id, session_id, at_ms, note and created_at. ${COMMON_NOTE}`,
      inputSchema: getMarkersInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_markers", async () =>
        jsonToolResult(
          await getMarkersForMcp(userId, {
            session_id: args.session_id,
            limit: args.limit,
            offset: args.offset,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_transcript",
    {
      title: "Read or search a transcript",
      description: `Read, search (literal query) or page the transcript segments of one session owned by the connected user. start_ms/end_ms select segments overlapping that millisecond range. Returns total, segments (id, session_id, start_ms, end_ms, text, created_at) and truncated (true when more segments exist). ${COMMON_NOTE}`,
      inputSchema: getTranscriptInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_transcript", async () =>
        jsonToolResult(
          await getTranscriptForMcp(userId, {
            session_id: args.session_id,
            query: args.query,
            start_ms: args.start_ms,
            end_ms: args.end_ms,
            limit: args.limit,
            offset: args.offset,
          }),
        ),
      ),
  );

  server.registerTool(
    "get_media",
    {
      title: "List session media",
      description: `List media files for one session owned by the connected user. Each item has id, track, kind, label, storage-relative path (<sessionId>/media/<name>), short-lived signed absolute url (<baseUrl>/api/files/<path>?expires=...&sig=...), mime_type, size_bytes, duration_ms and created_at. Recordings are not inlined: fetch the url with GET or HEAD while the signed URL is valid (1 hour); the OAuth Bearer token is also accepted. ${COMMON_NOTE}`,
      inputSchema: getMediaInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_media", async () => {
        const data = await getMediaForMcp(userId, args.session_id, baseUrl);
        return jsonToolResult(data as unknown as Record<string, unknown>);
      }),
  );

  server.registerTool(
    "get_screenshot",
    {
      title: "Read a screenshot image",
      description: `Return a screenshot stored in the shots folder of a session owned by the connected user as MCP image content plus a short description. path must look like <sessionId>/shots/<filename> (take it from an issue, sighting or question screenshot_path). Read-only. Images over 4 MiB are not inlined; the tool then returns a message with a short-lived signed /api/files URL (1 hour) to fetch directly. Missing, non-owned or non-shot paths return "Not found". ${COMMON_NOTE}`,
      inputSchema: getScreenshotInput,
      annotations: READ_ONLY,
    },
    async (args) =>
      runTool("get_screenshot", async () => {
        const result = await getScreenshotForMcp(userId, args.path, baseUrl);
        switch (result.kind) {
          case "image":
            return {
              content: [
                { type: "image", data: result.data, mimeType: result.mimeType },
                { type: "text", text: result.description },
              ],
            };
          case "too-large":
            return toolError(
              `Screenshot is ${result.size} bytes, above the 4 MiB inline limit. Fetch it with GET ${result.url} (short-lived signed URL, valid for 1 hour).`,
            );
          case "unsupported":
            return toolError(
              `File type ${result.mimeType} cannot be returned as an image. Fetch it with GET ${result.url} (short-lived signed URL, valid for 1 hour).`,
            );
          case "not-found":
            throw new ToolError("Not found");
        }
      }),
  );

  return server;
}

/* ---------- HTTP endpoint (/mcp) ---------- */

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  responseHeaders.set("Cache-Control", "no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(body), { status, headers: responseHeaders });
}

function rpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

function unauthorized(baseUrl: string): Response {
  return jsonResponse(401, rpcError(-32001, "Unauthorized"), {
    "WWW-Authenticate": bearerChallenge(baseUrl),
  });
}

/** An absent Origin is allowed; a present Origin must match the app/request origin. */
export function isAllowedMcpOrigin(originHeader: string | null, expectedOrigin: string): boolean {
  if (originHeader === null) return true;
  try {
    return new URL(originHeader).origin === expectedOrigin;
  } catch {
    return false;
  }
}

function expectedOrigin(url: URL): string {
  try {
    return new URL(appUrl()).origin;
  } catch {
    return url.origin;
  }
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<{ tooLarge: true } | { tooLarge: false; text: string }> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) return { tooLarge: true };
  }
  if (!request.body) return { tooLarge: false, text: "" };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { tooLarge: false, text: new TextDecoder().decode(merged) };
}

/**
 * Raw HTTP handler for the Streamable HTTP MCP endpoint.
 * POST only, stateless JSON responses, bearer-token authenticated, origin-checked and body-capped.
 */
export async function handleMcpRequest(request: Request, url?: URL): Promise<Response> {
  const currentUrl = url ?? new URL(request.url);
  const baseUrl = publicBaseUrl(currentUrl);
  try {
    if (request.method !== "POST") {
      return jsonResponse(405, rpcError(-32000, "Method not allowed"), { Allow: "POST" });
    }
    if (!isAllowedMcpOrigin(request.headers.get("origin"), expectedOrigin(currentUrl))) {
      return jsonResponse(403, rpcError(-32000, "Forbidden"));
    }
    const token = parseBearerHeader(request.headers.get("authorization"));
    if (!token) return unauthorized(baseUrl);
    const auth = await authenticateOAuthAccessToken(token);
    if (!auth || !auth.scope.split(/\s+/).includes(OAUTH_SCOPE)) return unauthorized(baseUrl);

    const body = await readBodyLimited(request, MAX_MCP_BODY_BYTES);
    if (body.tooLarge) return jsonResponse(413, rpcError(-32000, "Request body too large"));
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body.text);
    } catch {
      return jsonResponse(400, rpcError(-32700, "Parse error"));
    }

    const server = createMcpServerForUser(auth.userId, baseUrl);
    // No sessionIdGenerator = stateless Streamable HTTP (a fresh transport per request).
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody });
      return withNoStore(response);
    } finally {
      await server.close().catch(() => undefined);
    }
  } catch (error) {
    console.error(`[mcp] request failed: ${safeLogMessage(error)}`);
    return jsonResponse(500, rpcError(-32603, "Internal server error"));
  }
}
