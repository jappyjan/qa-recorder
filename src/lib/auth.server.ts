import * as client from "openid-client";
import { jwtVerify, SignJWT } from "jose";
import { SIGNED_IN_COOKIE, SIGNED_IN_COOKIE_PATH, SIGNED_IN_MARKER_MAX_AGE } from "./auth-search";

export interface Viewer {
  userId: string;
  email: string;
}

export const SESSION_COOKIE = "snag_session";
const OIDC_COOKIE = "snag_oidc";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const OIDC_SECONDS = 10 * 60;

export function appUrl(): string {
  const raw = process.env["APP_URL"]?.trim();
  if (!raw) throw new ConfigError("APP_URL is not set");
  return raw.replace(/\/+$/, "");
}

export function redirectUri(): string {
  const override = process.env["OIDC_REDIRECT_URI"]?.trim();
  if (override) return override;
  return `${appUrl()}/auth/callback`;
}

export class ConfigError extends Error {}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new ConfigError(`${name} is not set`);
  return value;
}

export function sessionSecret(): Uint8Array {
  const secret = process.env["SESSION_SECRET"]?.trim();
  if (!secret) throw new ConfigError("SESSION_SECRET is not set");
  const bytes = new TextEncoder().encode(secret);
  if (bytes.byteLength < 32) {
    throw new ConfigError("SESSION_SECRET must be at least 32 bytes long");
  }
  return bytes;
}

/**
 * Only allow an explicit same-origin relative path to the OAuth authorize page as the
 * post-login destination; anything else falls back to /sessions (never an open redirect).
 */
export function safeAuthNext(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > 2000) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f || value[index] === "\\") return null;
  }
  try {
    const parsed = new URL(value, "https://snag.invalid");
    if (parsed.origin !== "https://snag.invalid") return null;
    if (parsed.pathname !== "/oauth/authorize") return null;
    return value;
  } catch {
    return null;
  }
}

function isSecure(): boolean {
  try {
    return appUrl().startsWith("https://");
  } catch {
    return false;
  }
}

export function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const value = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

function cookieHeader(
  name: string,
  value: string,
  maxAge: number,
  path = "/",
  httpOnly = true,
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    "SameSite=Lax",
  ];
  if (httpOnly) parts.push("HttpOnly");
  if (isSecure()) parts.push("Secure");
  return parts.join("; ");
}

export function clearCookieHeader(name: string, path = "/", httpOnly = true): string {
  const parts = [`${name}=`, `Path=${path}`, "Max-Age=0", "SameSite=Lax"];
  if (httpOnly) parts.push("HttpOnly");
  if (isSecure()) parts.push("Secure");
  return parts.join("; ");
}

async function signToken(
  payload: Record<string, unknown>,
  subject: string | undefined,
  seconds: number,
): Promise<string> {
  const jwt = new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + seconds);
  if (subject) jwt.setSubject(subject);
  return jwt.sign(sessionSecret());
}

async function verifyToken(token: string, purpose: string) {
  try {
    const { payload } = await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"] });
    if (payload["purpose"] !== purpose) return null;
    return payload;
  } catch {
    return null;
  }
}

export async function createSessionToken(viewer: Viewer): Promise<string> {
  return signToken({ purpose: "session", email: viewer.email }, viewer.userId, SESSION_SECONDS);
}

export async function verifySessionToken(token: string): Promise<Viewer | null> {
  const payload = await verifyToken(token, "session");
  if (!payload || typeof payload.sub !== "string" || !payload.sub) return null;
  return {
    userId: payload.sub,
    email: typeof payload["email"] === "string" ? payload["email"] : "",
  };
}

export async function viewerFromCookieHeader(header: string | null): Promise<Viewer | null> {
  const token = readCookie(header, SESSION_COOKIE);
  if (!token) return null;
  return verifySessionToken(token);
}

export async function viewerFromRequest(request: Request): Promise<Viewer | null> {
  return viewerFromCookieHeader(request.headers.get("cookie"));
}

/* ---------- routing for the raw auth endpoints ---------- */

function normalizePath(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  return trimmed || "/";
}

function callbackPath(): string | null {
  try {
    return normalizePath(new URL(redirectUri()).pathname);
  } catch {
    return null;
  }
}

/** True for /auth/login, /auth/logout and the configured OIDC callback path (default /auth/callback). */
export function isAuthRoute(path: string): boolean {
  const normalized = normalizePath(path);
  if (normalized === "/auth/login" || normalized === "/auth/logout") return true;
  return normalized === (callbackPath() ?? "/auth/callback");
}

/** `OIDC_REDIRECT_URI` may live on any path (even another host behind the proxy), so honour it. */
function callbackCurrentUrl(requestUrl: URL): URL {
  const current = new URL(redirectUri());
  for (const [key, value] of requestUrl.searchParams) current.searchParams.set(key, value);
  return current;
}

function sameOrigin(request: Request): boolean {
  let expected: string;
  try {
    expected = new URL(appUrl()).origin;
  } catch {
    try {
      expected = new URL(request.url).origin;
    } catch {
      return false;
    }
  }
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === expected;
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite !== null) return fetchSite === "same-origin";
  const referer = request.headers.get("referer");
  if (referer !== null) {
    try {
      return new URL(referer).origin === expected;
    } catch {
      return false;
    }
  }
  return false;
}

/* ---------- OIDC (authorization code + PKCE, state, nonce) ---------- */

const FAILED_SIGN_IN = "/auth?problem=true";

let cached: { key: string; config: Promise<client.Configuration> } | undefined;

function clientAuthentication(secret: string): client.ClientAuth {
  const method = (
    process.env["OIDC_CLIENT_AUTH_METHOD"]?.trim() || "client_secret_post"
  ).toLowerCase();
  if (method === "client_secret_post") return client.ClientSecretPost(secret);
  if (method === "client_secret_basic") return client.ClientSecretBasic(secret);
  throw new ConfigError(
    "OIDC_CLIENT_AUTH_METHOD must be client_secret_post or client_secret_basic",
  );
}

function oidcConfig(): Promise<client.Configuration> {
  const issuer = requireEnv("OIDC_ISSUER_URL");
  const clientId = requireEnv("OIDC_CLIENT_ID");
  const clientSecret = requireEnv("OIDC_CLIENT_SECRET");
  const method = process.env["OIDC_CLIENT_AUTH_METHOD"]?.trim() || "client_secret_post";
  const auth = clientAuthentication(clientSecret);
  const key = `${issuer}\n${clientId}\n${clientSecret}\n${method}\n${redirectUri()}`;
  if (cached?.key === key) return cached.config;
  const config = (async () => {
    const server = new URL(issuer);
    const insecure = server.protocol === "http:";
    return client.discovery(
      server,
      clientId,
      { redirect_uris: [redirectUri()], response_types: ["code"] },
      auth,
      insecure ? { execute: [client.allowInsecureRequests] } : undefined,
    );
  })();
  cached = { key, config };
  config.catch(() => {
    if (cached?.config === config) cached = undefined;
  });
  return config;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function loginError(error: unknown): Response {
  if (error instanceof ConfigError) {
    console.error(`Sign-in is not configured: ${error.message}`);
    return plain(503, `Sign-in is not configured: ${error.message}`);
  }
  console.error("Could not start sign-in", error);
  return plain(502, "Your sign-in provider could not be reached. Please try again.");
}

async function startLogin(next: string | null): Promise<Response> {
  const configuredCallback = callbackPath();
  if (configuredCallback === "/auth/login" || configuredCallback === "/auth/logout") {
    throw new ConfigError("OIDC_REDIRECT_URI must not use /auth/login or /auth/logout");
  }
  const config = await oidcConfig();
  const verifier = client.randomPKCECodeVerifier();
  const challenge = await client.calculatePKCECodeChallenge(verifier);
  const state = client.randomState();
  const nonce = client.randomNonce();
  const authUrl = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(),
    response_type: "code",
    scope: "openid email profile",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    nonce,
  });
  const stateToken = await signToken(
    { purpose: "oidc", state, verifier, nonce, next },
    undefined,
    OIDC_SECONDS,
  );
  return redirect(authUrl.href, [cookieHeader(OIDC_COOKIE, stateToken, OIDC_SECONDS, "/auth")]);
}

async function handleCallback(url: URL, cookieHeaderValue: string | null): Promise<Response> {
  const clearState = clearCookieHeader(OIDC_COOKIE, "/auth");
  const stateToken = readCookie(cookieHeaderValue, OIDC_COOKIE);
  if (!stateToken) return redirect(FAILED_SIGN_IN, [clearState]);
  const statePayload = await verifyToken(stateToken, "oidc");
  if (
    !statePayload ||
    typeof statePayload["state"] !== "string" ||
    typeof statePayload["verifier"] !== "string" ||
    typeof statePayload["nonce"] !== "string"
  ) {
    return redirect(FAILED_SIGN_IN, [clearState]);
  }
  try {
    const config = await oidcConfig();
    const tokens = await client.authorizationCodeGrant(config, callbackCurrentUrl(url), {
      pkceCodeVerifier: statePayload["verifier"],
      expectedState: statePayload["state"],
      expectedNonce: statePayload["nonce"],
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims?.sub) throw new Error("The identity provider returned no subject");
    const viewer: Viewer = {
      userId: claims.sub,
      email: typeof claims["email"] === "string" ? claims["email"] : "",
    };
    const session = await createSessionToken(viewer);
    const next = safeAuthNext(
      typeof statePayload["next"] === "string" ? statePayload["next"] : null,
    );
    return redirect(next ?? "/sessions", [
      clearState,
      cookieHeader(SESSION_COOKIE, session, SESSION_SECONDS),
      cookieHeader(SIGNED_IN_COOKIE, "1", SIGNED_IN_MARKER_MAX_AGE, SIGNED_IN_COOKIE_PATH, false),
    ]);
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`Sign-in is not configured: ${error.message}`);
      return plain(503, `Sign-in is not configured: ${error.message}`);
    }
    console.error("Sign-in callback failed", error);
    return redirect(FAILED_SIGN_IN, [clearState]);
  }
}

export async function handleAuthRequest(request: Request, url: URL): Promise<Response> {
  const path = normalizePath(url.pathname);
  if (path === "/auth/login") {
    if (request.method !== "GET" && request.method !== "HEAD")
      return plain(405, "Method not allowed");
    try {
      return await startLogin(safeAuthNext(url.searchParams.get("next")));
    } catch (error) {
      return loginError(error);
    }
  }
  const callback = callbackPath() ?? "/auth/callback";
  if (path === callback) {
    if (request.method !== "GET") return plain(405, "Method not allowed");
    return handleCallback(url, request.headers.get("cookie"));
  }
  if (path === "/auth/logout") {
    // POST only and same-origin, like the CSRF middleware that protects server functions.
    if (request.method !== "POST") return plain(405, "Method not allowed");
    if (!sameOrigin(request)) return plain(403, "Cross-site sign-out is not allowed");
    const headers = new Headers({
      Location: "/auth",
      "Cache-Control": "no-store",
    });
    headers.append("Set-Cookie", clearCookieHeader(SESSION_COOKIE));
    headers.append("Set-Cookie", clearCookieHeader(OIDC_COOKIE, "/auth"));
    headers.append("Set-Cookie", clearCookieHeader(SIGNED_IN_COOKIE, SIGNED_IN_COOKIE_PATH, false));
    return new Response(null, { status: 303, headers });
  }
  return plain(404, "Not found");
}
