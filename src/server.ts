import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { handleAuthRequest, isAuthRoute } from "./lib/auth.server";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntry: ServerEntry | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (serverEntry) return serverEntry;
  const m = await import("@tanstack/react-start/server-entry");
  serverEntry = (m.default ?? m) as ServerEntry;
  return serverEntry;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

let booted: Promise<void> | undefined;

/** Applies the idempotent Postgres migrations on boot. Queries retry if the DB is not up yet. */
function boot(): Promise<void> {
  if (!booted) {
    booted = (async () => {
      const { startTusMaintenance } = await import("./lib/files.server");
      const { startOAuthMaintenance } = await import("./lib/oauth.server");
      startTusMaintenance();
      startOAuthMaintenance();
      if (!process.env["DATABASE_URL"]?.trim()) {
        console.warn("[db] DATABASE_URL is not set; database routes will fail");
        return;
      }
      const { ensureSchema } = await import("./lib/db.server");
      await ensureSchema();
      console.log("[db] schema ready");
    })().catch((error) => {
      console.error("[db] migration at boot failed; will retry on first query", error);
    });
  }
  return booted;
}

/** Readiness: database reachable and migrations applied. */
async function health(): Promise<Response> {
  try {
    if (!process.env["DATABASE_URL"]?.trim()) throw new Error("DATABASE_URL is not set");
    const { getSql } = await import("./lib/db.server");
    const sql = await getSql();
    await sql`SELECT 1`;
    return Response.json({ ok: true });
  } catch (error) {
    console.error("[healthz] not ready", error);
    return Response.json({ ok: false }, { status: 503 });
  }
}

/** Auth/OAuth routes, TUS uploads, private file serving, MCP and health never go through SSR. */
async function handleRaw(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/healthz") {
    return health();
  }
  if (isAuthRoute(path)) {
    return handleAuthRequest(request, url);
  }
  if (path.startsWith("/.well-known/oauth-") || path === "/oauth" || path.startsWith("/oauth/")) {
    const { handleOAuthRequest } = await import("./lib/oauth-http.server");
    const response = await handleOAuthRequest(request, url);
    if (response) return response;
  }
  if (path === "/files" || path.startsWith("/files/")) {
    const { handleTusRequest } = await import("./lib/files.server");
    return handleTusRequest(request);
  }
  if (path.startsWith("/api/files/")) {
    const { handleFileApi } = await import("./lib/files.server");
    return handleFileApi(request, url);
  }
  if (path === "/api/ingest" || path.startsWith("/api/ingest/")) {
    const { handleIngestRequest } = await import("./lib/ingest.server");
    return handleIngestRequest(request, url);
  }
  if (path === "/mcp" || path === "/mcp/") {
    const { handleMcpRequest } = await import("./lib/mcp.server");
    return handleMcpRequest(request, url);
  }
  return null;
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    try {
      void boot();
      const raw = await handleRaw(request);
      if (raw) return raw;
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return new Response(renderErrorPage(), {
        status: 500,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  },
};
