import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ISql } from "postgres";
import { SignJWT, jwtVerify } from "jose";
import { appUrl, sessionSecret } from "./auth.server";
import { getSql, jsonValue, toText } from "./db.server";
import type { McpConnection } from "./mcp-oauth.functions";

type Raw = Record<string, unknown>;

export const OAUTH_SCOPE = "snag:read";
export const OAUTH_SUPPORTED_SCOPES = [OAUTH_SCOPE] as const;
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const OAUTH_AUTHORIZATION_CODE_TTL_SECONDS = 300;
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
export const OAUTH_CONSENT_TTL_SECONDS = 10 * 60;
export const OAUTH_SIGNED_FILE_TTL_SECONDS = 3600;
export const MAX_DCR_REDIRECT_URIS = 5;
export const MAX_OAUTH_CLIENTS = 200;

const ACCESS_TOKEN_PREFIX = "snag_oa_at_";
const REFRESH_TOKEN_PREFIX = "snag_oa_rt_";
const CODE_PREFIX = "snag_oa_code_";
const CLIENT_PREFIX = "snag_oauth_";

const str = (value: unknown, fallback = ""): string =>
  value === null || value === undefined ? fallback : toText(value);
const nullableStr = (value: unknown): string | null =>
  value === null || value === undefined ? null : toText(value);

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/* ---------- token / code primitives ---------- */

export function hashOAuthValue(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function generateOpaqueValue(prefix: string): { value: string; hash: string } {
  const value = `${prefix}${randomBytes(32).toString("base64url")}`;
  return { value, hash: hashOAuthValue(value) };
}

/** Extracts the token from `Authorization: Bearer <token>`; null when malformed/absent. */
export function parseBearerHeader(header: string | null | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer[ \t]+([^\s]+)$/i.exec(header.trim());
  return match?.[1] ?? null;
}

/* ---------- PKCE (S256 only) ---------- */

const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function isValidPkceVerifier(verifier: string): boolean {
  return VERIFIER_RE.test(verifier);
}

export function isValidPkceChallenge(challenge: string): boolean {
  return CHALLENGE_RE.test(challenge);
}

export function pkceChallengeForVerifier(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!isValidPkceVerifier(verifier) || !CHALLENGE_RE.test(challenge)) return false;
  return safeEqual(pkceChallengeForVerifier(verifier), challenge);
}

/* ---------- scope, redirect URIs, DCR validation ---------- */

/** Returns the canonical scope string, or null when any requested scope is unsupported. */
export function normalizeScope(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return OAUTH_SCOPE;
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return OAUTH_SCOPE;
  for (const part of parts) {
    if (!(OAUTH_SUPPORTED_SCOPES as readonly string[]).includes(part)) return null;
  }
  return OAUTH_SCOPE;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/** Absolute https URL anywhere, or http only on loopback; never fragments or credentials. */
export function isValidRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > 2000) return false;
  if (raw.trim() !== raw) return false;
  if (raw.includes("#")) return false;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "") return false;
  if (url.hostname.length === 0) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return isLoopbackHost(url.hostname);
  return false;
}

export type DcrValidation =
  | { ok: true; clientName: string; redirectUris: string[] }
  | { ok: false; error: string; description: string };

export function validateDcrRequest(input: unknown): DcrValidation {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      error: "invalid_client_metadata",
      description: "Request body must be a JSON object",
    };
  }
  const body = input as Record<string, unknown>;
  const rawUris = body["redirect_uris"];
  if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > MAX_DCR_REDIRECT_URIS) {
    return {
      ok: false,
      error: "invalid_redirect_uri",
      description: `redirect_uris must be a non-empty array of at most ${MAX_DCR_REDIRECT_URIS} URLs`,
    };
  }
  const redirectUris: string[] = [];
  for (const raw of rawUris) {
    if (!isValidRedirectUri(raw)) {
      return {
        ok: false,
        error: "invalid_redirect_uri",
        description:
          "Each redirect URI must be an absolute https URL, or http only for localhost/127.0.0.1/[::1], without fragments or credentials",
      };
    }
    redirectUris.push(raw);
  }
  const rawName = body["client_name"];
  let clientName = "MCP client";
  if (rawName !== undefined && rawName !== null) {
    if (typeof rawName !== "string") {
      return {
        ok: false,
        error: "invalid_client_metadata",
        description: "client_name must be a string",
      };
    }
    const trimmed = rawName.trim();
    if (trimmed.length > 100) {
      return {
        ok: false,
        error: "invalid_client_metadata",
        description: "client_name must be at most 100 characters",
      };
    }
    if (trimmed.length > 0) clientName = trimmed;
  }
  return { ok: true, clientName, redirectUris };
}

/* ---------- consent token (signed HS256 JWT with SESSION_SECRET) ---------- */

export interface OAuthConsentPayload {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string | null;
  state: string | null;
  userId: string;
}

export async function signConsentToken(
  payload: OAuthConsentPayload,
  seconds = OAUTH_CONSENT_TTL_SECONDS,
): Promise<string> {
  return new SignJWT({ purpose: "oauth_consent", ...payload })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + seconds)
    .sign(sessionSecret());
}

export async function verifyConsentToken(token: string): Promise<OAuthConsentPayload | null> {
  try {
    const { payload } = await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"] });
    if (payload["purpose"] !== "oauth_consent") return null;
    const clientId = payload["client_id"];
    const redirectUri = payload["redirect_uri"];
    const codeChallenge = payload["code_challenge"];
    const scope = payload["scope"];
    const resource = payload["resource"];
    const state = payload["state"];
    const userId = payload["userId"];
    if (
      typeof clientId !== "string" ||
      !clientId ||
      typeof redirectUri !== "string" ||
      !redirectUri ||
      typeof codeChallenge !== "string" ||
      !isValidPkceChallenge(codeChallenge) ||
      typeof scope !== "string" ||
      !scope ||
      typeof userId !== "string" ||
      !userId
    ) {
      return null;
    }
    if (resource !== null && typeof resource !== "string") return null;
    if (state !== null && typeof state !== "string") return null;
    return {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      scope,
      resource: resource ?? null,
      state: state ?? null,
      userId,
    };
  } catch {
    return null;
  }
}

/* ---------- escaped HTML pages ---------- */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PAGE_STYLE = `
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #f5f4f2; color: #1c1917;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  main { width: min(440px, calc(100vw - 32px)); background: #fff; border: 1px solid #e7e5e4;
    border-radius: 14px; padding: 28px; box-shadow: 0 1px 2px rgba(28, 25, 23, 0.04), 0 8px 24px rgba(28, 25, 23, 0.06); }
  .brand { display: inline-flex; align-items: center; gap: 8px; font-weight: 700; letter-spacing: -0.01em;
    margin-bottom: 18px; }
  .dot { width: 10px; height: 10px; border-radius: 999px; background: #dc2626; }
  h1 { font-size: 20px; line-height: 1.25; margin: 0 0 8px; letter-spacing: -0.01em; }
  p { font-size: 14px; line-height: 1.55; color: #44403c; margin: 0 0 12px; }
  .meta { background: #fafaf9; border: 1px solid #e7e5e4; border-radius: 10px; padding: 12px 14px;
    margin: 16px 0; font-size: 13px; line-height: 1.6; color: #44403c; }
  .meta strong { color: #1c1917; font-weight: 600; }
  .meta code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px;
    overflow-wrap: anywhere; color: #1c1917; }
  .scope { display: flex; gap: 10px; align-items: flex-start; margin: 14px 0 22px; font-size: 14px; line-height: 1.5; }
  .scope .check { color: #16a34a; font-weight: 700; }
  .actions { display: flex; gap: 10px; justify-content: flex-end; }
  button { appearance: none; border-radius: 9px; padding: 9px 16px; font: inherit; font-size: 14px;
    font-weight: 600; cursor: pointer; border: 1px solid #d6d3d1; background: #fff; color: #1c1917; }
  button.allow { background: #dc2626; border-color: #dc2626; color: #fff; }
  button:hover { filter: brightness(0.97); }
  .muted { color: #78716c; font-size: 12px; margin-top: 18px; margin-bottom: 0; }
  .error h1 { color: #b91c1c; }
`;

export function renderOAuthErrorPage(title: string, message: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Snag</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main class="error" role="main">
  <div class="brand"><span class="dot" aria-hidden="true"></span>Snag</div>
  <h1>${escapeHtml(title)}</h1>
  <p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

export interface ConsentPageInput {
  clientName: string;
  redirectUri: string;
  email: string;
  scope: string;
  consentToken: string;
}

export function renderConsentPage(input: ConsentPageInput): string {
  let redirectHost = input.redirectUri;
  let redirectDisplay = input.redirectUri;
  try {
    const parsed = new URL(input.redirectUri);
    redirectHost = parsed.host;
    redirectDisplay = parsed.href;
  } catch {
    // Keep the raw registered URI as a safe escaped fallback.
  }
  const scopes = input.scope.split(/\s+/).filter(Boolean);
  const scopeText =
    scopes.includes(OAUTH_SCOPE) || scopes.length === 0
      ? "Read your Snag QA sessions, issues, transcripts, screenshots and recordings"
      : input.scope;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${escapeHtml(input.clientName)} — Snag</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main role="main" aria-labelledby="consent-title">
  <div class="brand"><span class="dot" aria-hidden="true"></span>Snag</div>
  <h1 id="consent-title">Authorize ${escapeHtml(input.clientName)}</h1>
  <p><strong>${escapeHtml(input.clientName)}</strong> wants to connect to your Snag account as
    <strong>${escapeHtml(input.email || "your account")}</strong>.</p>
  <div class="meta">
    <div><strong>Signed in as:</strong> ${escapeHtml(input.email || "your account")}</div>
    <div><strong>Client:</strong> ${escapeHtml(input.clientName)}</div>
    <div><strong>Redirect host:</strong> <code>${escapeHtml(redirectHost)}</code></div>
    <div><strong>Redirect URI:</strong> <code>${escapeHtml(redirectDisplay)}</code></div>
  </div>
  <div class="scope">
    <span class="check" aria-hidden="true">✓</span>
    <div><strong>${escapeHtml(scopeText)}</strong><br>
      <span style="color:#78716c;font-size:13px">This access is read-only. ${escapeHtml(input.clientName)} cannot change, delete, export or send anything.</span>
    </div>
  </div>
  <form method="post" action="/oauth/authorize">
    <input type="hidden" name="consent_token" value="${escapeHtml(input.consentToken)}">
    <div class="actions">
      <button type="submit" name="decision" value="deny">Deny</button>
      <button type="submit" name="decision" value="allow" class="allow">Allow</button>
    </div>
  </form>
  <p class="muted">You can revoke this connection at any time in Snag Settings → MCP access.</p>
</main>
</body>
</html>`;
}

/** Full response headers for the consent page and OAuth error pages. */
export function oauthHtmlHeaders(): Headers {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  return headers;
}

/* ---------- short-lived signed file URLs ---------- */

function fileSignature(path: string, expires: number): string {
  return createHmac("sha256", sessionSecret())
    .update(`${path}\n${expires}`, "utf8")
    .digest("base64url");
}

export function signFileUrl(
  path: string,
  nowMs = Date.now(),
  ttlSeconds = OAUTH_SIGNED_FILE_TTL_SECONDS,
): { expires: number; sig: string } {
  const expires = Math.floor(nowMs / 1000) + ttlSeconds;
  return { expires, sig: fileSignature(path, expires) };
}

export function buildSignedFileUrl(baseUrl: string, path: string, nowMs = Date.now()): string {
  const { expires, sig } = signFileUrl(path, nowMs);
  return `${baseUrl}/api/files/${path}?expires=${expires}&sig=${encodeURIComponent(sig)}`;
}

export function verifyFileSignature(
  path: string,
  expiresRaw: string | null,
  sig: string | null,
  nowMs = Date.now(),
): boolean {
  if (!expiresRaw || !sig) return false;
  if (!/^\d{1,12}$/.test(expiresRaw)) return false;
  const expires = Number(expiresRaw);
  if (!Number.isSafeInteger(expires)) return false;
  if (expires <= Math.floor(nowMs / 1000)) return false;
  try {
    return safeEqual(fileSignature(path, expires), sig);
  } catch {
    return false;
  }
}

/* ---------- metadata builders ---------- */

export function publicBaseUrl(url: URL): string {
  try {
    return appUrl();
  } catch {
    return url.origin;
  }
}

export function protectedResourceMetadata(baseUrl: string) {
  return {
    resource: `${baseUrl}/mcp`,
    authorization_servers: [baseUrl],
    scopes_supported: [...OAUTH_SUPPORTED_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Snag",
  };
}

export function authorizationServerMetadata(baseUrl: string) {
  return {
    issuer: baseUrl,
    authorization_endpoint: `${baseUrl}/oauth/authorize`,
    token_endpoint: `${baseUrl}/oauth/token`,
    registration_endpoint: `${baseUrl}/oauth/register`,
    revocation_endpoint: `${baseUrl}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [...OAUTH_SUPPORTED_SCOPES],
  };
}

export function bearerChallenge(baseUrl: string): string {
  return `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`;
}

/* ---------- database: clients, codes, tokens ---------- */

export interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

function mapClient(row: Raw): OAuthClient {
  const rawUris = jsonValue(row["redirect_uris"]);
  const redirectUris = Array.isArray(rawUris)
    ? rawUris.filter((value): value is string => typeof value === "string")
    : [];
  return {
    clientId: str(row["client_id"]),
    clientName: str(row["client_name"]),
    redirectUris,
    createdAt: str(row["created_at"]),
  };
}

async function acquireGrantLock(db: ISql, userId: string, clientId: string): Promise<void> {
  await db`SELECT pg_advisory_xact_lock(hashtext(${`oauth:${userId}:${clientId}`})::bigint)`;
}

export type RegisterOAuthClientResult =
  { ok: true; client: OAuthClient } | { ok: false; reason: "limit" };

export async function registerOAuthClient(input: {
  clientName: string;
  redirectUris: string[];
}): Promise<RegisterOAuthClientResult> {
  const sql = await getSql();
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('oauth:clients')::bigint)`;
    // Prune old clients that were never used by any code/token before applying the cap.
    await tx`
      DELETE FROM oauth_clients c
      WHERE c.created_at < now() - interval '1 hour'
        AND NOT EXISTS (
          SELECT 1 FROM oauth_authorization_codes ac WHERE ac.client_id = c.client_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM oauth_access_tokens at WHERE at.client_id = c.client_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM oauth_refresh_tokens rt WHERE rt.client_id = c.client_id
        )
    `;
    const counted = await tx<{ total: number }[]>`
      SELECT count(*)::int AS total FROM oauth_clients
    `;
    if ((counted[0]?.total ?? 0) >= MAX_OAUTH_CLIENTS) {
      return { ok: false, reason: "limit" } as const;
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const clientId = `${CLIENT_PREFIX}${randomBytes(18).toString("base64url")}`;
      const rows = await tx<Raw[]>`
        INSERT INTO oauth_clients (client_id, client_name, redirect_uris)
        VALUES (${clientId}, ${input.clientName}, ${tx.json(input.redirectUris)})
        ON CONFLICT (client_id) DO NOTHING
        RETURNING client_id, client_name, redirect_uris, created_at
      `;
      if (rows[0]) return { ok: true, client: mapClient(rows[0]) } as const;
    }
    throw new Error("Could not register the OAuth client");
  });
}

export async function getOAuthClient(clientId: string): Promise<OAuthClient | null> {
  if (!clientId) return null;
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT client_id, client_name, redirect_uris, created_at
    FROM oauth_clients WHERE client_id = ${clientId} LIMIT 1
  `;
  return rows[0] ? mapClient(rows[0]) : null;
}

export async function createOAuthAuthorizationCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string | null;
}): Promise<string> {
  const sql = await getSql();
  const expiresAt = new Date(Date.now() + OAUTH_AUTHORIZATION_CODE_TTL_SECONDS * 1000);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const generated = generateOpaqueValue(CODE_PREFIX);
    const rows = await sql<{ id: string }[]>`
      INSERT INTO oauth_authorization_codes (
        code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at
      ) VALUES (
        ${generated.hash}, ${input.clientId}, ${input.userId}, ${input.redirectUri},
        ${input.codeChallenge}, ${input.scope}, ${input.resource}, ${expiresAt}
      )
      ON CONFLICT (code_hash) DO NOTHING
      RETURNING id
    `;
    if (rows[0]) return generated.value;
  }
  throw new Error("Could not create the authorization code");
}

export interface IssuedOAuthTokens {
  accessToken: string;
  refreshToken: string;
  scope: string;
  expiresIn: number;
}

export type OAuthTokenGrantResult =
  { ok: true; tokens: IssuedOAuthTokens } | { ok: false; error: "invalid_grant" | "invalid_scope" };

async function insertTokenPair(
  db: ISql,
  input: { userId: string; clientId: string; scope: string; authorizedAt: Date },
): Promise<IssuedOAuthTokens> {
  const access = generateOpaqueValue(ACCESS_TOKEN_PREFIX);
  const refresh = generateOpaqueValue(REFRESH_TOKEN_PREFIX);
  const accessExpires = new Date(Date.now() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000);
  const refreshExpires = new Date(Date.now() + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000);
  const accessRows = await db<{ id: string }[]>`
    INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, scope, expires_at)
    VALUES (${access.hash}, ${input.clientId}, ${input.userId}, ${input.scope}, ${accessExpires})
    ON CONFLICT (token_hash) DO NOTHING
    RETURNING id
  `;
  if (!accessRows[0]) throw new Error("Could not create the access token");
  const refreshRows = await db<{ id: string }[]>`
    INSERT INTO oauth_refresh_tokens (
      token_hash, client_id, user_id, scope, expires_at, authorized_at
    )
    VALUES (
      ${refresh.hash}, ${input.clientId}, ${input.userId}, ${input.scope}, ${refreshExpires},
      ${input.authorizedAt}
    )
    ON CONFLICT (token_hash) DO NOTHING
    RETURNING id
  `;
  if (!refreshRows[0]) throw new Error("Could not create the refresh token");
  return {
    accessToken: access.value,
    refreshToken: refresh.value,
    scope: input.scope,
    expiresIn: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  };
}

export async function exchangeOAuthAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<OAuthTokenGrantResult> {
  if (!input.code || !input.redirectUri || !input.codeVerifier) {
    return { ok: false, error: "invalid_grant" };
  }
  const sql = await getSql();
  const codeHash = hashOAuthValue(input.code);
  const pre = await sql<{ user_id: string; client_id: string }[]>`
    SELECT user_id, client_id FROM oauth_authorization_codes
    WHERE code_hash = ${codeHash} LIMIT 1
  `;
  const preRow = pre[0];
  if (!preRow) return { ok: false, error: "invalid_grant" };
  return sql.begin(async (tx) => {
    await acquireGrantLock(tx, preRow.user_id, preRow.client_id);
    const rows = await tx<Raw[]>`
      SELECT id, client_id, user_id, redirect_uri, code_challenge, scope, expires_at, used_at
      FROM oauth_authorization_codes
      WHERE code_hash = ${codeHash}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { ok: false, error: "invalid_grant" } as const;
    if (row["used_at"] !== null && row["used_at"] !== undefined) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (new Date(toText(row["expires_at"])).getTime() <= Date.now()) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (str(row["client_id"]) !== input.clientId) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (str(row["redirect_uri"]) !== input.redirectUri) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (!verifyPkceS256(input.codeVerifier, str(row["code_challenge"]))) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    const marked = await tx<{ id: string }[]>`
      UPDATE oauth_authorization_codes SET used_at = now()
      WHERE id = ${str(row["id"])}::uuid AND used_at IS NULL
      RETURNING id
    `;
    if (!marked[0]) return { ok: false, error: "invalid_grant" } as const;
    const tokens = await insertTokenPair(tx, {
      userId: str(row["user_id"]),
      clientId: input.clientId,
      scope: str(row["scope"], OAUTH_SCOPE),
      authorizedAt: new Date(),
    });
    return { ok: true, tokens } as const;
  });
}

export async function refreshOAuthTokens(input: {
  refreshToken: string;
  clientId: string;
  requestedScope: string | null;
}): Promise<OAuthTokenGrantResult> {
  if (!input.refreshToken) return { ok: false, error: "invalid_grant" };
  const sql = await getSql();
  const tokenHash = hashOAuthValue(input.refreshToken);
  const pre = await sql<{ user_id: string; client_id: string }[]>`
    SELECT user_id, client_id FROM oauth_refresh_tokens
    WHERE token_hash = ${tokenHash} LIMIT 1
  `;
  const preRow = pre[0];
  if (!preRow) return { ok: false, error: "invalid_grant" };
  return sql.begin(async (tx) => {
    await acquireGrantLock(tx, preRow.user_id, preRow.client_id);
    const rows = await tx<Raw[]>`
      SELECT id, client_id, user_id, scope, expires_at, revoked_at, authorized_at
      FROM oauth_refresh_tokens
      WHERE token_hash = ${tokenHash}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { ok: false, error: "invalid_grant" } as const;
    if (str(row["client_id"]) !== input.clientId) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (row["revoked_at"] !== null && row["revoked_at"] !== undefined) {
      // Reuse of a rotated/revoked refresh token: revoke the whole active token family.
      const ownerId = str(row["user_id"]);
      const ownerClientId = str(row["client_id"]);
      await tx`
        UPDATE oauth_access_tokens SET revoked_at = now()
        WHERE user_id = ${ownerId} AND client_id = ${ownerClientId} AND revoked_at IS NULL
      `;
      await tx`
        UPDATE oauth_refresh_tokens SET revoked_at = now()
        WHERE user_id = ${ownerId} AND client_id = ${ownerClientId} AND revoked_at IS NULL
      `;
      return { ok: false, error: "invalid_grant" } as const;
    }
    if (new Date(toText(row["expires_at"])).getTime() <= Date.now()) {
      return { ok: false, error: "invalid_grant" } as const;
    }
    const scope = str(row["scope"], OAUTH_SCOPE);
    if (input.requestedScope !== null && input.requestedScope !== scope) {
      return { ok: false, error: "invalid_scope" } as const;
    }
    const revoked = await tx<{ id: string }[]>`
      UPDATE oauth_refresh_tokens SET revoked_at = now()
      WHERE id = ${str(row["id"])}::uuid AND revoked_at IS NULL
      RETURNING id
    `;
    if (!revoked[0]) return { ok: false, error: "invalid_grant" } as const;
    const tokens = await insertTokenPair(tx, {
      userId: str(row["user_id"]),
      clientId: input.clientId,
      scope,
      authorizedAt: new Date(toText(row["authorized_at"])),
    });
    return { ok: true, tokens } as const;
  });
}

/**
 * RFC 7009: always succeeds (unknown or foreign-client tokens are a no-op).
 * Revoking a refresh token revokes the whole active token pair/family for that grant; revoking
 * an access token revokes only that access token hash (optionally scoped by client_id).
 */
export async function revokeOAuthToken(input: {
  token: string;
  clientId?: string | null;
}): Promise<void> {
  if (!input.token) return;
  const sql = await getSql();
  const hash = hashOAuthValue(input.token);
  const clientId = input.clientId?.trim() || null;
  await sql.begin(async (tx) => {
    const accessMatches = await tx<{ user_id: string; client_id: string }[]>`
      SELECT user_id, client_id FROM oauth_access_tokens
      WHERE token_hash = ${hash}
      ${clientId ? tx`AND client_id = ${clientId}` : tx``}
    `;
    const refreshMatches = await tx<{ user_id: string; client_id: string }[]>`
      SELECT user_id, client_id FROM oauth_refresh_tokens
      WHERE token_hash = ${hash}
      ${clientId ? tx`AND client_id = ${clientId}` : tx``}
    `;
    const lockPairs = new Map<string, { userId: string; clientId: string }>();
    for (const row of [...accessMatches, ...refreshMatches]) {
      lockPairs.set(`${row.user_id}\u0000${row.client_id}`, {
        userId: row.user_id,
        clientId: row.client_id,
      });
    }
    for (const key of [...lockPairs.keys()].sort()) {
      const pair = lockPairs.get(key);
      if (pair) await acquireGrantLock(tx, pair.userId, pair.clientId);
    }
    if (refreshMatches.length > 0) {
      const refreshPairs = new Map<string, { userId: string; clientId: string }>();
      for (const row of refreshMatches) {
        refreshPairs.set(`${row.user_id}\u0000${row.client_id}`, {
          userId: row.user_id,
          clientId: row.client_id,
        });
      }
      for (const pair of refreshPairs.values()) {
        await tx`
          UPDATE oauth_access_tokens
          SET revoked_at = COALESCE(revoked_at, now())
          WHERE user_id = ${pair.userId} AND client_id = ${pair.clientId}
            AND revoked_at IS NULL
        `;
        await tx`
          UPDATE oauth_refresh_tokens
          SET revoked_at = COALESCE(revoked_at, now())
          WHERE user_id = ${pair.userId} AND client_id = ${pair.clientId}
            AND revoked_at IS NULL
        `;
      }
    } else if (accessMatches.length > 0) {
      await tx`
        UPDATE oauth_access_tokens SET revoked_at = COALESCE(revoked_at, now())
        WHERE token_hash = ${hash}
        ${clientId ? tx`AND client_id = ${clientId}` : tx``}
      `;
    }
  });
}

export interface OAuthTokenContext {
  userId: string;
  tokenId: string;
  clientId: string;
  scope: string;
}

/** Validates an OAuth access token by SHA-256 hash, rejecting revoked/expired tokens. */
export async function authenticateOAuthAccessToken(
  token: string,
): Promise<OAuthTokenContext | null> {
  if (!token || token.length > 500) return null;
  const sql = await getSql();
  const rows = await sql<{ id: string; user_id: string; client_id: string; scope: string }[]>`
    UPDATE oauth_access_tokens
    SET last_used_at = now()
    WHERE token_hash = ${hashOAuthValue(token)}
      AND revoked_at IS NULL
      AND expires_at > now()
    RETURNING id, user_id, client_id, scope
  `;
  const row = rows[0];
  return row
    ? { userId: row.user_id, tokenId: row.id, clientId: row.client_id, scope: row.scope }
    : null;
}

/* ---------- Settings → MCP access connections ---------- */

export async function listMcpConnectionsForUser(userId: string): Promise<McpConnection[]> {
  const sql = await getSql();
  const rows = await sql<Raw[]>`
    SELECT c.client_id, c.client_name,
      min(t.authorized_at) AS authorized_at,
      max(t.last_used_at) AS last_used_at,
      max(t.expires_at) AS expires_at
    FROM (
      SELECT client_id, user_id, authorized_at,
        NULL::timestamptz AS last_used_at, expires_at
      FROM oauth_refresh_tokens
      WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
      UNION ALL
      SELECT client_id, user_id, created_at AS authorized_at,
        last_used_at, NULL::timestamptz AS expires_at
      FROM oauth_access_tokens
      WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
    ) t
    JOIN oauth_clients c ON c.client_id = t.client_id
    GROUP BY c.client_id, c.client_name
    ORDER BY authorized_at DESC, c.client_id ASC
  `;
  return rows.map((row) => ({
    client_id: str(row["client_id"]),
    client_name: str(row["client_name"]),
    authorized_at: str(row["authorized_at"]),
    last_used_at: nullableStr(row["last_used_at"]),
    expires_at: nullableStr(row["expires_at"]),
  }));
}

/**
 * Revokes all active access + refresh tokens (and pending codes) for one user's client.
 * Idempotent for the owner: true when any token/code row exists for that user+client, even if
 * already revoked/expired; false only when there is no relation at all.
 */
export async function revokeMcpConnectionForUser(
  userId: string,
  clientId: string,
): Promise<boolean> {
  const sql = await getSql();
  return sql.begin(async (tx) => {
    await acquireGrantLock(tx, userId, clientId);
    const relation = await tx<{ found: boolean }[]>`
      SELECT (
        EXISTS (
          SELECT 1 FROM oauth_access_tokens WHERE user_id = ${userId} AND client_id = ${clientId}
        )
        OR EXISTS (
          SELECT 1 FROM oauth_refresh_tokens WHERE user_id = ${userId} AND client_id = ${clientId}
        )
        OR EXISTS (
          SELECT 1 FROM oauth_authorization_codes WHERE user_id = ${userId} AND client_id = ${clientId}
        )
      ) AS found
    `;
    const hasRelation = relation[0]?.found === true;
    await tx`
      UPDATE oauth_access_tokens SET revoked_at = COALESCE(revoked_at, now())
      WHERE user_id = ${userId} AND client_id = ${clientId} AND revoked_at IS NULL
    `;
    await tx`
      UPDATE oauth_refresh_tokens SET revoked_at = COALESCE(revoked_at, now())
      WHERE user_id = ${userId} AND client_id = ${clientId} AND revoked_at IS NULL
    `;
    await tx`
      UPDATE oauth_authorization_codes SET used_at = COALESCE(used_at, now())
      WHERE user_id = ${userId} AND client_id = ${clientId} AND used_at IS NULL
    `;
    return hasRelation;
  });
}

/* ---------- opportunistic OAuth data maintenance ---------- */

export interface OAuthPruneResult {
  codes: number;
  accessTokens: number;
  refreshTokens: number;
  clients: number;
}

/** Deletes old expired/revoked tokens, old codes and old unused clients (safe NOT EXISTS checks). */
export async function pruneOAuthData(): Promise<OAuthPruneResult> {
  const sql = await getSql();
  return sql.begin(async (tx) => {
    const codes = await tx<{ id: string }[]>`
      DELETE FROM oauth_authorization_codes
      WHERE expires_at < now() - interval '1 day'
      RETURNING id
    `;
    const accessTokens = await tx<{ id: string }[]>`
      DELETE FROM oauth_access_tokens
      WHERE expires_at < now() - interval '30 days'
      RETURNING id
    `;
    const refreshTokens = await tx<{ id: string }[]>`
      DELETE FROM oauth_refresh_tokens
      WHERE expires_at < now() - interval '30 days'
         OR (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days')
      RETURNING id
    `;
    const clients = await tx<{ client_id: string }[]>`
      DELETE FROM oauth_clients c
      WHERE c.created_at < now() - interval '1 day'
        AND NOT EXISTS (
          SELECT 1 FROM oauth_authorization_codes ac WHERE ac.client_id = c.client_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM oauth_access_tokens at WHERE at.client_id = c.client_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM oauth_refresh_tokens rt WHERE rt.client_id = c.client_id
        )
      RETURNING c.client_id
    `;
    return {
      codes: codes.length,
      accessTokens: accessTokens.length,
      refreshTokens: refreshTokens.length,
      clients: clients.length,
    };
  });
}

const OAUTH_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let oauthSweepTimer: NodeJS.Timeout | undefined;

/** Runs one cleanup at startup and then hourly; the timer does not keep the process alive. */
export function startOAuthMaintenance(): void {
  if (oauthSweepTimer) return;
  void pruneOAuthData().catch((error) => {
    console.error("Could not prune OAuth data", error);
  });
  oauthSweepTimer = setInterval(() => {
    void pruneOAuthData().catch((error) => {
      console.error("Could not prune OAuth data", error);
    });
  }, OAUTH_SWEEP_INTERVAL_MS);
  oauthSweepTimer.unref?.();
}
