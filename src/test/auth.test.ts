// @vitest-environment node
import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, importJWK, jwtVerify, SignJWT } from "jose";
import {
  ConfigError,
  SESSION_COOKIE,
  appUrl,
  clearCookieHeader,
  createSessionToken,
  handleAuthRequest,
  isAuthRoute,
  readCookie,
  redirectUri,
  safeAuthNext,
  verifySessionToken,
  viewerFromCookieHeader,
  viewerFromRequest,
} from "@/lib/auth.server";
import { SIGNED_IN_COOKIE, SIGNED_IN_COOKIE_PATH, normalizeAuthSearch } from "@/lib/auth-search";

const SECRET = "unit-test-session-secret-0123456789abcdef";
const ENV = [
  "SESSION_SECRET",
  "APP_URL",
  "OIDC_ISSUER_URL",
  "OIDC_CLIENT_ID",
  "OIDC_CLIENT_SECRET",
  "OIDC_REDIRECT_URI",
  "OIDC_CLIENT_AUTH_METHOD",
] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((key) => [key, process.env[key]]));
  process.env["SESSION_SECRET"] = SECRET;
  process.env["APP_URL"] = "https://qa.example.com";
  delete process.env["OIDC_ISSUER_URL"];
  delete process.env["OIDC_CLIENT_ID"];
  delete process.env["OIDC_CLIENT_SECRET"];
  delete process.env["OIDC_REDIRECT_URI"];
  delete process.env["OIDC_CLIENT_AUTH_METHOD"];
});

afterEach(() => {
  for (const key of ENV) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.restoreAllMocks();
});

function cookieFrom(response: Response, name: string): string | null {
  for (const value of response.headers.getSetCookie()) {
    const first = value.split(";")[0] ?? "";
    if (first.startsWith(`${name}=`)) return first.slice(name.length + 1);
  }
  return null;
}

describe("signed session cookie", () => {
  it("round-trips a viewer and rejects tampering or another secret", async () => {
    const token = await createSessionToken({ userId: "user-123", email: "owner@example.com" });
    await expect(verifySessionToken(token)).resolves.toEqual({
      userId: "user-123",
      email: "owner@example.com",
    });
    const tampered = `${token.slice(0, -1)}${token.endsWith("x") ? "y" : "x"}`;
    await expect(verifySessionToken(tampered)).resolves.toBeNull();
    process.env["SESSION_SECRET"] = "another-secret-that-is-long-enough-for-hs256";
    await expect(verifySessionToken(token)).resolves.toBeNull();
  });

  it("rejects a SESSION_SECRET shorter than 32 bytes with a clear ConfigError", async () => {
    process.env["SESSION_SECRET"] = "too-short";
    const failure = await createSessionToken({ userId: "u", email: "u@example.com" }).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(ConfigError);
    expect((failure as Error).message).toMatch(/at least 32 bytes/);
    // A long multi-byte secret also passes by UTF-8 byte length.
    process.env["SESSION_SECRET"] = "é".repeat(16);
    await expect(createSessionToken({ userId: "u", email: "u@example.com" })).resolves.toBeTruthy();
  });

  it("reads the session cookie and ignores other cookies", async () => {
    const token = await createSessionToken({ userId: "u1", email: "u@example.com" });
    const header = `theme=dark; ${SESSION_COOKIE}=${token}; other=1`;
    expect(readCookie(header, SESSION_COOKIE)).toBe(token);
    await expect(viewerFromCookieHeader(header)).resolves.toEqual({
      userId: "u1",
      email: "u@example.com",
    });
    await expect(viewerFromCookieHeader("theme=dark")).resolves.toBeNull();
    await expect(viewerFromRequest(new Request("https://qa.example.com/"))).resolves.toBeNull();
    const request = new Request("https://qa.example.com/", { headers: { cookie: header } });
    await expect(viewerFromRequest(request)).resolves.toEqual({
      userId: "u1",
      email: "u@example.com",
    });
  });

  it("marks cookies Secure on an https public origin and HttpOnly always", () => {
    const header = clearCookieHeader(SESSION_COOKIE);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Secure");
    process.env["APP_URL"] = "http://localhost:3000";
    expect(clearCookieHeader(SESSION_COOKIE)).not.toContain("Secure");
  });

  it("accepts only a same-origin /oauth/authorize path as the post-login next target", () => {
    expect(safeAuthNext("/oauth/authorize?client_id=abc&state=1")).toBe(
      "/oauth/authorize?client_id=abc&state=1",
    );
    expect(safeAuthNext("/oauth/authorize")).toBe("/oauth/authorize");
    expect(safeAuthNext("/sessions")).toBeNull();
    expect(safeAuthNext("/oauth/authorize/../sessions")).toBeNull();
    expect(safeAuthNext("//evil.example/oauth/authorize")).toBeNull();
    expect(safeAuthNext("https://evil.example/oauth/authorize")).toBeNull();
    expect(safeAuthNext("/oauth/authorize\\evil")).toBeNull();
    expect(safeAuthNext(null)).toBeNull();
    expect(safeAuthNext("")).toBeNull();
  });

  it("derives the callback URL from APP_URL with an OIDC_REDIRECT_URI override", () => {
    expect(appUrl()).toBe("https://qa.example.com");
    expect(redirectUri()).toBe("https://qa.example.com/auth/callback");
    process.env["OIDC_REDIRECT_URI"] = "https://login.example.com/cb";
    expect(redirectUri()).toBe("https://login.example.com/cb");
  });
});

describe("auth routing and sign-in failure search", () => {
  it("routes /auth/login, /auth/logout and the configured callback path (with or without trailing slash)", () => {
    expect(isAuthRoute("/auth/login")).toBe(true);
    expect(isAuthRoute("/auth/login/")).toBe(true);
    expect(isAuthRoute("/auth/callback")).toBe(true);
    expect(isAuthRoute("/auth/callback/")).toBe(true);
    expect(isAuthRoute("/auth/logout")).toBe(true);
    expect(isAuthRoute("/auth")).toBe(false);
    expect(isAuthRoute("/sessions")).toBe(false);

    process.env["OIDC_REDIRECT_URI"] = "https://qa.example.com/oidc/callback";
    expect(isAuthRoute("/oidc/callback")).toBe(true);
    expect(isAuthRoute("/auth/callback")).toBe(false);
  });

  it("accepts ?problem=1 and ?problem=true for the sign-in page (no SearchParamError)", () => {
    expect(normalizeAuthSearch({ problem: "1" })).toEqual({ problem: true });
    expect(normalizeAuthSearch({ problem: 1 })).toEqual({ problem: true });
    expect(normalizeAuthSearch({ problem: "true" })).toEqual({ problem: true });
    expect(normalizeAuthSearch({ problem: true })).toEqual({ problem: true });
    expect(normalizeAuthSearch({})).toEqual({});
    expect(normalizeAuthSearch({ problem: "false" })).toEqual({});
    expect(normalizeAuthSearch({ expired: "1" })).toEqual({ expired: true });
    expect(normalizeAuthSearch({ offline: "true" })).toEqual({ offline: true });
    expect(normalizeAuthSearch({ expired: "false" })).toEqual({});
  });
});

describe("auth routes", () => {
  it("returns 503 from /auth/login when OIDC is not configured", async () => {
    const request = new Request("https://qa.example.com/auth/login");
    const response = await handleAuthRequest(request, new URL(request.url));
    expect(response.status).toBe(503);
  });

  it("returns 503 when OIDC_CLIENT_AUTH_METHOD is unknown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env["OIDC_ISSUER_URL"] = "https://idp.example.com";
    process.env["OIDC_CLIENT_ID"] = "snag";
    process.env["OIDC_CLIENT_SECRET"] = "secret";
    process.env["OIDC_CLIENT_AUTH_METHOD"] = "client_secret_jwt";
    const request = new Request("https://qa.example.com/auth/login");
    const response = await handleAuthRequest(request, new URL(request.url));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("OIDC_CLIENT_AUTH_METHOD");
  });

  it("returns 502 from /auth/login when the provider cannot be discovered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env["OIDC_ISSUER_URL"] = "http://127.0.0.1:9";
    process.env["OIDC_CLIENT_ID"] = "snag";
    process.env["OIDC_CLIENT_SECRET"] = "secret";
    const request = new Request("https://qa.example.com/auth/login");
    const response = await handleAuthRequest(request, new URL(request.url));
    expect(response.status).toBe(502);
  });

  it("returns 503 instead of 502 when the provider is up but SESSION_SECRET is too short", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const base = await startMockIdp("post", "snag-secret", "unused", async () => ({
      id_token: "unused",
    }));
    try {
      process.env["APP_URL"] = "http://127.0.0.1:3000";
      process.env["OIDC_ISSUER_URL"] = base;
      process.env["OIDC_CLIENT_ID"] = "snag-client";
      process.env["OIDC_CLIENT_SECRET"] = "snag-secret";
      process.env["SESSION_SECRET"] = "short";
      const loginUrl = "http://127.0.0.1:3000/auth/login";
      const response = await handleAuthRequest(new Request(loginUrl), new URL(loginUrl));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("at least 32 bytes");
    } finally {
      await stopServer();
    }
  });

  it("rejects a callback without the signed state cookie and points to the sign-in page", async () => {
    const request = new Request("https://qa.example.com/auth/callback?code=x&state=y");
    const response = await handleAuthRequest(request, new URL(request.url));
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location).toBe("/auth?problem=true");
    const parsed = new URL(location, "https://qa.example.com");
    expect(normalizeAuthSearch({ problem: parsed.searchParams.get("problem") })).toEqual({
      problem: true,
    });
    expect(response.headers.getSetCookie().some((v) => v.startsWith("snag_oidc=;"))).toBe(true);
  });

  it("only accepts same-origin POST logout and clears both auth cookies", async () => {
    const logoutUrl = "https://qa.example.com/auth/logout";
    const ok = await handleAuthRequest(
      new Request(logoutUrl, { method: "POST", headers: { origin: "https://qa.example.com" } }),
      new URL(logoutUrl),
    );
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/auth");
    const cookies = ok.headers.getSetCookie();
    expect(
      cookies.some((v) => v.startsWith(`${SESSION_COOKIE}=;`) && v.includes("Max-Age=0")),
    ).toBe(true);
    expect(cookies.some((v) => v.startsWith("snag_oidc=;") && v.includes("Path=/auth"))).toBe(true);

    const get = await handleAuthRequest(
      new Request(logoutUrl, { method: "GET", headers: { origin: "https://qa.example.com" } }),
      new URL(logoutUrl),
    );
    expect(get.status).toBe(405);

    const crossSite = await handleAuthRequest(
      new Request(logoutUrl, { method: "POST", headers: { origin: "https://evil.example" } }),
      new URL(logoutUrl),
    );
    expect(crossSite.status).toBe(403);

    const noOrigin = await handleAuthRequest(
      new Request(logoutUrl, { method: "POST" }),
      new URL(logoutUrl),
    );
    expect(noOrigin.status).toBe(403);

    const sameSiteHeader = await handleAuthRequest(
      new Request(logoutUrl, { method: "POST", headers: { "sec-fetch-site": "same-origin" } }),
      new URL(logoutUrl),
    );
    expect(sameSiteHeader.status).toBe(303);
  });
});

/* ---------- mock OIDC provider ---------- */

let idp: Server | undefined;

async function stopServer() {
  if (idp) await new Promise<void>((resolve) => idp!.close(() => resolve()));
  idp = undefined;
}

async function startMockIdp(
  method: "post" | "basic",
  clientSecret: string,
  expectedRedirectUri: string,
  makeToken: () => Promise<Record<string, unknown>>,
): Promise<string> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const publicJwk = {
    ...(await exportJWK(publicKey)),
    kid: "test-key",
    use: "sig",
    alg: "RS256",
  };
  const privateJwk = await exportJWK(privateKey);
  const signingKey = await importJWK(privateJwk, "RS256");
  state.signingKey = signingKey;
  state.expectedRedirectUri = expectedRedirectUri;
  state.clientSecret = clientSecret;
  state.method = method;

  return new Promise<string>((resolve) => {
    idp = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const origin = `http://127.0.0.1:${(idp!.address() as { port: number }).port}`;
      if (url.pathname === "/.well-known/openid-configuration") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            jwks_uri: `${origin}/jwks`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["RS256"],
            token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      if (url.pathname === "/jwks") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: [publicJwk] }));
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        state.tokenRequests++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        const verifier = form.get("code_verifier") ?? "";
        const { createHash } = await import("node:crypto");
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        // oauth4webapi percent-encodes RFC 6749 unreserved characters in Basic credentials.
        const encodeBasic = (value: string) =>
          encodeURIComponent(value).replace(
            /[-_.!~*'()]/g,
            (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
          );
        const basic = `Basic ${Buffer.from(
          `${encodeBasic("snag-client")}:${encodeBasic(clientSecret)}`,
        ).toString("base64")}`;
        const authOk =
          method === "basic"
            ? req.headers.authorization === basic && form.get("client_secret") === null
            : form.get("client_secret") === clientSecret && req.headers.authorization === undefined;
        const valid =
          form.get("grant_type") === "authorization_code" &&
          form.get("code") === "good-code" &&
          authOk &&
          form.get("redirect_uri") === expectedRedirectUri &&
          challenge === state.challenge;
        if (!valid) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_grant" }));
          return;
        }
        const idToken = await new SignJWT({
          email: "owner@example.com",
          nonce: state.nonce,
        })
          .setProtectedHeader({ alg: "RS256", kid: "test-key" })
          .setIssuer(origin)
          .setAudience("snag-client")
          .setSubject("oidc-sub-42")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(signingKey);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-token",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: idToken,
            ...(await makeToken()),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    idp.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(idp!.address() as { port: number }).port}`);
    });
  });
}

const state = {
  challenge: "",
  nonce: "",
  tokenRequests: 0,
  expectedRedirectUri: "",
  clientSecret: "",
  method: "post" as "post" | "basic",
  signingKey: undefined as unknown as Awaited<ReturnType<typeof importJWK>>,
};

describe("OIDC authorization code + PKCE flow", () => {
  afterEach(async () => {
    await stopServer();
  });

  async function runFlow(options: {
    method: "post" | "basic";
    override: string | null;
    secure?: boolean;
    next?: string;
    expectedLocation?: string;
  }) {
    state.challenge = "";
    state.nonce = "";
    state.tokenRequests = 0;
    const origin = options.secure ? "https://qa.example.com" : "http://127.0.0.1:3000";
    const expectedRedirect = options.override ?? `${origin}/auth/callback`;
    const base = await startMockIdp(
      options.method,
      "snag-secret",
      expectedRedirect,
      async () => ({}),
    );
    process.env["APP_URL"] = origin;
    process.env["OIDC_ISSUER_URL"] = base;
    process.env["OIDC_CLIENT_ID"] = "snag-client";
    process.env["OIDC_CLIENT_SECRET"] = "snag-secret";
    if (options.method === "basic") process.env["OIDC_CLIENT_AUTH_METHOD"] = "client_secret_basic";
    if (options.override) process.env["OIDC_REDIRECT_URI"] = options.override;

    const loginUrl = `${origin}/auth/login${
      options.next !== undefined ? `?next=${encodeURIComponent(options.next)}` : ""
    }`;
    const login = await handleAuthRequest(new Request(loginUrl), new URL(loginUrl));
    expect(login.status).toBe(302);
    const location = new URL(login.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(`${base}/authorize`);
    expect(location.searchParams.get("response_type")).toBe("code");
    expect(location.searchParams.get("scope")).toContain("openid");
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("redirect_uri")).toBe(expectedRedirect);
    state.challenge = location.searchParams.get("code_challenge") ?? "";
    state.nonce = location.searchParams.get("nonce") ?? "";
    const oauthState = location.searchParams.get("state") ?? "";
    expect(state.challenge).not.toBe("");
    expect(state.nonce).not.toBe("");
    expect(oauthState).not.toBe("");

    // Routing knows the override path as an auth callback.
    expect(isAuthRoute(new URL(expectedRedirect).pathname)).toBe(true);

    const stateCookieValue = cookieFrom(login, "snag_oidc");
    expect(stateCookieValue).toBeTruthy();
    const { payload: statePayload } = await jwtVerify(
      decodeURIComponent(stateCookieValue!),
      new TextEncoder().encode(SECRET),
    );
    expect(statePayload["state"]).toBe(oauthState);

    const callbackUrl = `${expectedRedirect}?code=good-code&state=${encodeURIComponent(oauthState)}`;
    const callback = await handleAuthRequest(
      new Request(callbackUrl, { headers: { cookie: `snag_oidc=${stateCookieValue}` } }),
      new URL(callbackUrl),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("location")).toBe(
      options.expectedLocation ?? options.next ?? "/sessions",
    );
    expect(state.tokenRequests).toBe(1);
    const sessionValue = cookieFrom(callback, SESSION_COOKIE);
    expect(sessionValue).toBeTruthy();
    const setCookie = callback.headers
      .getSetCookie()
      .find((v) => v.startsWith(`${SESSION_COOKIE}=`));
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    if (options.secure) expect(setCookie).toContain("Secure");
    else expect(setCookie).not.toContain("Secure");
    const markerSetCookie = callback.headers
      .getSetCookie()
      .find((v) => v.startsWith(`${SIGNED_IN_COOKIE}=`));
    expect(markerSetCookie).toBe(
      `${SIGNED_IN_COOKIE}=1; Path=${SIGNED_IN_COOKIE_PATH}; Max-Age=60; SameSite=Lax${options.secure ? "; Secure" : ""}`,
    );
    await expect(verifySessionToken(decodeURIComponent(sessionValue!))).resolves.toEqual({
      userId: "oidc-sub-42",
      email: "owner@example.com",
    });

    const badCallback = `${expectedRedirect}?code=good-code&state=wrong`;
    const bad = await handleAuthRequest(
      new Request(badCallback, { headers: { cookie: `snag_oidc=${stateCookieValue}` } }),
      new URL(badCallback),
    );
    expect(bad.status).toBe(302);
    expect(bad.headers.get("location")).toBe("/auth?problem=true");
    expect(bad.headers.getSetCookie().some((v) => v.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    expect(bad.headers.getSetCookie().some((v) => v.startsWith(`${SIGNED_IN_COOKIE}=`))).toBe(
      false,
    );
  }

  it("works with client_secret_post and the default callback path", async () => {
    await runFlow({ method: "post", override: null });
  });

  it("sets a Secure short-lived sign-in marker on an https public origin", async () => {
    await runFlow({ method: "post", override: null, secure: true });
  });

  it("honours an OIDC_REDIRECT_URI override path and client_secret_basic", async () => {
    await runFlow({ method: "basic", override: "http://127.0.0.1:3000/custom/callback" });
  });

  it("returns to a safe OAuth authorize next path after sign-in", async () => {
    await runFlow({
      method: "post",
      override: null,
      next: "/oauth/authorize?client_id=snag_oauth_abc&state=xyz",
    });
  });

  it("ignores an unsafe next target and keeps the default landing page", async () => {
    await runFlow({
      method: "post",
      override: null,
      next: "https://evil.example/oauth/authorize",
      expectedLocation: "/sessions",
    });
  });
});
