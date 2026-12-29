import { viewerFromRequest } from "./auth.server";
import {
  authorizationServerMetadata,
  createOAuthAuthorizationCode,
  exchangeOAuthAuthorizationCode,
  getOAuthClient,
  isValidPkceChallenge,
  normalizeScope,
  oauthHtmlHeaders,
  protectedResourceMetadata,
  publicBaseUrl,
  refreshOAuthTokens,
  registerOAuthClient,
  renderConsentPage,
  renderOAuthErrorPage,
  revokeOAuthToken,
  signConsentToken,
  validateDcrRequest,
  verifyConsentToken,
  type IssuedOAuthTokens,
} from "./oauth.server";

const MAX_DCR_BODY_BYTES = 16 * 1024;
const MAX_AUTHORIZE_BODY_BYTES = 16 * 1024;
const MAX_TOKEN_BODY_BYTES = 32 * 1024;

function safeLogMessage(error: unknown): string {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : "unknown error";
  return message.slice(0, 300);
}

function jsonResponse(
  status: number,
  body: unknown,
  options: { headers?: Record<string, string> | undefined; pragma?: boolean } = {},
): Response {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  if (options.pragma) headers.set("Pragma", "no-cache");
  return new Response(JSON.stringify(body), { status, headers });
}

function oauthErrorResponse(
  status: number,
  error: string,
  description?: string,
  headers?: Record<string, string>,
): Response {
  const body: Record<string, string> = { error };
  if (description) body["error_description"] = description;
  return jsonResponse(status, body, { pragma: true, headers });
}

function tokenSuccess(tokens: IssuedOAuthTokens): Response {
  return jsonResponse(
    200,
    {
      access_token: tokens.accessToken,
      token_type: "Bearer",
      expires_in: tokens.expiresIn,
      refresh_token: tokens.refreshToken,
      scope: tokens.scope,
    },
    { pragma: true },
  );
}

function htmlResponse(status: number, html: string): Response {
  return new Response(html, { status, headers: oauthHtmlHeaders() });
}

function errorPage(status: number, title: string, message: string): Response {
  return htmlResponse(status, renderOAuthErrorPage(title, message));
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function requestOriginAllowed(request: Request, url: URL): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  let expected: string;
  try {
    expected = new URL(publicBaseUrl(url)).origin;
  } catch {
    expected = url.origin;
  }
  try {
    return new URL(origin).origin === expected;
  } catch {
    return false;
  }
}

function isFormContentType(header: string | null): boolean {
  return (header ?? "").toLowerCase().split(";")[0]?.trim() === "application/x-www-form-urlencoded";
}

function isJsonContentType(header: string | null): boolean {
  const mediaType = (header ?? "").toLowerCase().split(";")[0]?.trim();
  return mediaType === "application/json" || (mediaType?.endsWith("+json") ?? false);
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

/* ---------- metadata ---------- */

function handleMetadataRequest(
  request: Request,
  url: URL,
  kind: "protected-resource" | "authorization-server",
): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse(
      405,
      { error: "method_not_allowed", error_description: "Only GET and HEAD are allowed" },
      { headers: { Allow: "GET, HEAD" } },
    );
  }
  const base = publicBaseUrl(url);
  const body =
    kind === "protected-resource"
      ? protectedResourceMetadata(base)
      : authorizationServerMetadata(base);
  if (request.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return jsonResponse(200, body);
}

/* ---------- dynamic client registration (RFC 7591) ---------- */

async function handleRegisterRequest(request: Request, _url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return jsonResponse(
      405,
      { error: "method_not_allowed", error_description: "Only POST is allowed" },
      { headers: { Allow: "POST" } },
    );
  }
  try {
    if (!isJsonContentType(request.headers.get("content-type"))) {
      return oauthErrorResponse(
        415,
        "invalid_client_metadata",
        "Content-Type must be application/json",
      );
    }
    const body = await readBodyLimited(request, MAX_DCR_BODY_BYTES);
    if (body.tooLarge) {
      return oauthErrorResponse(413, "invalid_client_metadata", "Request body too large");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return oauthErrorResponse(400, "invalid_client_metadata", "Invalid JSON body");
    }
    const validation = validateDcrRequest(parsed);
    if (!validation.ok) {
      return oauthErrorResponse(400, validation.error, validation.description);
    }
    const registered = await registerOAuthClient({
      clientName: validation.clientName,
      redirectUris: validation.redirectUris,
    });
    if (!registered.ok) {
      return jsonResponse(
        429,
        {
          error: "temporarily_unavailable",
          error_description: "Too many registered OAuth clients; try again later",
        },
        { headers: { "Retry-After": "3600" } },
      );
    }
    const client = registered.client;
    const issuedAt = Math.floor(new Date(client.createdAt).getTime() / 1000);
    return jsonResponse(201, {
      client_id: client.clientId,
      client_id_issued_at: Number.isFinite(issuedAt) ? issuedAt : Math.floor(Date.now() / 1000),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  } catch (error) {
    console.error(`[oauth] registration failed: ${safeLogMessage(error)}`);
    return oauthErrorResponse(500, "server_error", "Internal server error");
  }
}

/* ---------- authorization endpoint + consent ---------- */

function authorizationRedirect(
  redirectUri: string,
  params: { code?: string; error?: string; errorDescription?: string; state: string | null },
): Response {
  const target = new URL(redirectUri);
  if (params.code !== undefined) target.searchParams.set("code", params.code);
  if (params.error !== undefined) target.searchParams.set("error", params.error);
  if (params.errorDescription !== undefined) {
    target.searchParams.set("error_description", params.errorDescription);
  }
  if (params.state !== null) target.searchParams.set("state", params.state);
  return redirectResponse(target.href);
}

async function handleAuthorizeGet(request: Request, url: URL): Promise<Response> {
  const base = publicBaseUrl(url);
  const params = url.searchParams;
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const client = clientId ? await getOAuthClient(clientId) : null;
  if (!client || !redirectUri || !client.redirectUris.includes(redirectUri)) {
    return errorPage(
      400,
      "Invalid authorization request",
      "The client is unknown or the redirect URI is not registered for this client.",
    );
  }

  const state = params.get("state");
  if (state !== null && state.length > 2000) {
    return authorizationRedirect(redirectUri, {
      error: "invalid_request",
      errorDescription: "state is too long",
      state: null,
    });
  }
  const responseType = params.get("response_type");
  if (responseType === null || responseType === "") {
    return authorizationRedirect(redirectUri, {
      error: "invalid_request",
      errorDescription: "response_type is required",
      state,
    });
  }
  if (responseType !== "code") {
    return authorizationRedirect(redirectUri, {
      error: "unsupported_response_type",
      errorDescription: "Only response_type=code is supported",
      state,
    });
  }
  const codeChallenge = params.get("code_challenge") ?? "";
  const challengeMethod = params.get("code_challenge_method") ?? "";
  if (challengeMethod !== "S256" || !isValidPkceChallenge(codeChallenge)) {
    return authorizationRedirect(redirectUri, {
      error: "invalid_request",
      errorDescription: "PKCE with code_challenge_method=S256 is required",
      state,
    });
  }
  const scope = normalizeScope(params.get("scope"));
  if (!scope) {
    return authorizationRedirect(redirectUri, {
      error: "invalid_scope",
      errorDescription: "Only the snag:read scope is supported",
      state,
    });
  }
  const rawResource = params.get("resource");
  const expectedResource = `${base}/mcp`;
  if (rawResource !== null && rawResource !== expectedResource) {
    return authorizationRedirect(redirectUri, {
      error: "invalid_target",
      errorDescription: "Invalid resource",
      state,
    });
  }

  const viewer = await viewerFromRequest(request);
  if (!viewer) {
    const next = `${url.pathname}${url.search}`;
    return redirectResponse(`/auth/login?next=${encodeURIComponent(next)}`);
  }

  const consentToken = await signConsentToken({
    client_id: client.clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    scope,
    resource: rawResource,
    state,
    userId: viewer.userId,
  });
  return htmlResponse(
    200,
    renderConsentPage({
      clientName: client.clientName,
      redirectUri,
      email: viewer.email,
      scope,
      consentToken,
    }),
  );
}

async function handleAuthorizePost(request: Request, url: URL): Promise<Response> {
  if (!requestOriginAllowed(request, url)) {
    return errorPage(403, "Not allowed", "Cross-site authorization requests are not allowed.");
  }
  if (!isFormContentType(request.headers.get("content-type"))) {
    return errorPage(400, "Invalid request", "Expected an application/x-www-form-urlencoded form.");
  }
  const body = await readBodyLimited(request, MAX_AUTHORIZE_BODY_BYTES);
  if (body.tooLarge) {
    return errorPage(413, "Invalid request", "The consent form is too large.");
  }
  const viewer = await viewerFromRequest(request);
  if (!viewer) {
    return errorPage(401, "Sign in required", "Sign in to Snag to authorize this client.");
  }
  const form = new URLSearchParams(body.text);
  const payload = await verifyConsentToken(form.get("consent_token") ?? "");
  if (!payload) {
    return errorPage(
      400,
      "Invalid consent request",
      "This authorization request is invalid or has expired. Please start again from your MCP client.",
    );
  }
  if (viewer.userId !== payload.userId) {
    return errorPage(
      403,
      "Not allowed",
      "This authorization request belongs to a different account.",
    );
  }
  const decision = form.get("decision");
  if (decision !== "allow" && decision !== "deny") {
    return errorPage(400, "Invalid request", "Choose Allow or Deny.");
  }
  const client = await getOAuthClient(payload.client_id);
  if (!client || !client.redirectUris.includes(payload.redirect_uri)) {
    return errorPage(400, "Invalid request", "The client or redirect URI is no longer valid.");
  }
  if (decision === "deny") {
    return authorizationRedirect(payload.redirect_uri, {
      error: "access_denied",
      errorDescription: "The user denied the request",
      state: payload.state,
    });
  }
  const scope = normalizeScope(payload.scope);
  if (!scope) {
    return errorPage(400, "Invalid request", "Only the snag:read scope is supported.");
  }
  const code = await createOAuthAuthorizationCode({
    clientId: payload.client_id,
    userId: viewer.userId,
    redirectUri: payload.redirect_uri,
    codeChallenge: payload.code_challenge,
    scope,
    resource: payload.resource,
  });
  return authorizationRedirect(payload.redirect_uri, { code, state: payload.state });
}

async function handleAuthorizeRequest(request: Request, url: URL): Promise<Response> {
  try {
    if (request.method === "GET") return await handleAuthorizeGet(request, url);
    if (request.method === "POST") return await handleAuthorizePost(request, url);
    return jsonResponse(
      405,
      { error: "method_not_allowed", error_description: "Only GET and POST are allowed" },
      { headers: { Allow: "GET, POST" } },
    );
  } catch (error) {
    console.error(`[oauth] authorization failed: ${safeLogMessage(error)}`);
    return errorPage(
      500,
      "Something went wrong",
      "The authorization request could not be completed.",
    );
  }
}

/* ---------- token endpoint ---------- */

async function handleTokenRequest(request: Request, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return oauthErrorResponse(405, "invalid_request", "Only POST is allowed", { Allow: "POST" });
  }
  try {
    if (!isFormContentType(request.headers.get("content-type"))) {
      return oauthErrorResponse(
        400,
        "invalid_request",
        "Content-Type must be application/x-www-form-urlencoded",
      );
    }
    const body = await readBodyLimited(request, MAX_TOKEN_BODY_BYTES);
    if (body.tooLarge) {
      return oauthErrorResponse(413, "invalid_request", "Request body too large");
    }
    const form = new URLSearchParams(body.text);
    const grantType = form.get("grant_type") ?? "";
    if (!grantType) return oauthErrorResponse(400, "invalid_request", "grant_type is required");
    const clientId = (form.get("client_id") ?? "").trim();
    if (!clientId) return oauthErrorResponse(400, "invalid_request", "client_id is required");
    const client = await getOAuthClient(clientId);
    if (!client) return oauthErrorResponse(400, "invalid_client", "Unknown client");

    const resource = form.get("resource");
    const expectedResource = `${publicBaseUrl(url)}/mcp`;
    if (resource !== null && resource !== expectedResource) {
      return oauthErrorResponse(400, "invalid_target", "Invalid resource");
    }

    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const redirectUri = form.get("redirect_uri") ?? "";
      const codeVerifier = form.get("code_verifier") ?? "";
      if (!code || !redirectUri || !codeVerifier) {
        return oauthErrorResponse(
          400,
          "invalid_request",
          "code, redirect_uri and code_verifier are required",
        );
      }
      const result = await exchangeOAuthAuthorizationCode({
        code,
        clientId,
        redirectUri,
        codeVerifier,
      });
      if (!result.ok) {
        return oauthErrorResponse(
          400,
          result.error,
          result.error === "invalid_grant"
            ? "Invalid or expired authorization code"
            : "Only the snag:read scope is supported",
        );
      }
      return tokenSuccess(result.tokens);
    }

    if (grantType === "refresh_token") {
      const refreshToken = form.get("refresh_token") ?? "";
      if (!refreshToken) {
        return oauthErrorResponse(400, "invalid_request", "refresh_token is required");
      }
      let requestedScope: string | null = null;
      const rawScope = form.get("scope");
      if (rawScope !== null) {
        requestedScope = normalizeScope(rawScope);
        if (!requestedScope) {
          return oauthErrorResponse(400, "invalid_scope", "Only the snag:read scope is supported");
        }
      }
      const result = await refreshOAuthTokens({ refreshToken, clientId, requestedScope });
      if (!result.ok) {
        return oauthErrorResponse(
          400,
          result.error,
          result.error === "invalid_grant"
            ? "Invalid or expired refresh token"
            : "Requested scope is not allowed",
        );
      }
      return tokenSuccess(result.tokens);
    }

    return oauthErrorResponse(400, "unsupported_grant_type", "Unsupported grant_type");
  } catch (error) {
    console.error(`[oauth] token request failed: ${safeLogMessage(error)}`);
    return oauthErrorResponse(500, "server_error", "Internal server error");
  }
}

/* ---------- revocation endpoint (RFC 7009) ---------- */

async function handleRevokeRequest(request: Request, _url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return oauthErrorResponse(405, "invalid_request", "Only POST is allowed", { Allow: "POST" });
  }
  try {
    if (!isFormContentType(request.headers.get("content-type"))) {
      return oauthErrorResponse(
        400,
        "invalid_request",
        "Content-Type must be application/x-www-form-urlencoded",
      );
    }
    const body = await readBodyLimited(request, MAX_TOKEN_BODY_BYTES);
    if (body.tooLarge) {
      return oauthErrorResponse(413, "invalid_request", "Request body too large");
    }
    const form = new URLSearchParams(body.text);
    const token = form.get("token") ?? "";
    if (!token) return oauthErrorResponse(400, "invalid_request", "token is required");
    await revokeOAuthToken({ token, clientId: form.get("client_id") });
    return jsonResponse(200, {}, { pragma: true });
  } catch (error) {
    console.error(`[oauth] revocation failed: ${safeLogMessage(error)}`);
    return oauthErrorResponse(500, "server_error", "Internal server error");
  }
}

/* ---------- routing ---------- */

/** Raw HTTP routes for OAuth metadata, authorization, token, registration and revocation. */
export async function handleOAuthRequest(request: Request, url: URL): Promise<Response | null> {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;
  if (
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return handleMetadataRequest(request, url, "protected-resource");
  }
  if (
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/oauth-authorization-server/mcp"
  ) {
    return handleMetadataRequest(request, url, "authorization-server");
  }
  if (path === "/oauth/register") return handleRegisterRequest(request, url);
  if (path === "/oauth/authorize") return handleAuthorizeRequest(request, url);
  if (path === "/oauth/token") return handleTokenRequest(request, url);
  if (path === "/oauth/revoke") return handleRevokeRequest(request, url);
  return null;
}
