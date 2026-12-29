// @vitest-environment node
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeAuthNext } from "@/lib/auth.server";
import { MCP_TOOL_INPUT_SCHEMAS, MCP_TOOL_NAMES, handleMcpRequest } from "@/lib/mcp.server";
import {
  OAUTH_ACCESS_TOKEN_TTL_SECONDS,
  OAUTH_REFRESH_TOKEN_TTL_SECONDS,
  OAUTH_SCOPE,
  authorizationServerMetadata,
  bearerChallenge,
  buildSignedFileUrl,
  escapeHtml,
  generateOpaqueValue,
  hashOAuthValue,
  isValidPkceChallenge,
  isValidPkceVerifier,
  isValidRedirectUri,
  normalizeScope,
  parseBearerHeader,
  pkceChallengeForVerifier,
  protectedResourceMetadata,
  renderConsentPage,
  renderOAuthErrorPage,
  signConsentToken,
  signFileUrl,
  validateDcrRequest,
  verifyConsentToken,
  verifyFileSignature,
  verifyPkceS256,
} from "@/lib/oauth.server";
import { handleOAuthRequest } from "@/lib/oauth-http.server";

const UUID = "11111111-2222-4333-8444-555555555555";
const SECRET = "unit-test-session-secret-0123456789abcdef";
const VERIFIER = "a".repeat(43);

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("OAuth primitives", () => {
  it("hashes opaque values with sha256 and prefix", () => {
    const generated = generateOpaqueValue("snag_oa_at_");
    expect(generated.value.startsWith("snag_oa_at_")).toBe(true);
    expect(generated.value.slice("snag_oa_at_".length)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generated.hash).toBe(createHash("sha256").update(generated.value).digest("hex"));
    expect(generated.hash).not.toContain(generated.value);
    expect(hashOAuthValue("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(generateOpaqueValue("x_").value).not.toBe(generateOpaqueValue("x_").value);
  });

  it("verifies PKCE S256 only with valid verifiers", () => {
    const challenge = pkceChallengeForVerifier(VERIFIER);
    expect(challenge).toBe(createHash("sha256").update(VERIFIER).digest("base64url"));
    expect(isValidPkceChallenge(challenge)).toBe(true);
    expect(isValidPkceVerifier(VERIFIER)).toBe(true);
    expect(verifyPkceS256(VERIFIER, challenge)).toBe(true);
    expect(verifyPkceS256("b".repeat(43), challenge)).toBe(false);
    expect(verifyPkceS256("short", challenge)).toBe(false);
    expect(verifyPkceS256("a".repeat(129), challenge)).toBe(false);
    expect(verifyPkceS256(`${"a".repeat(42)}!`, challenge)).toBe(false);
    expect(verifyPkceS256(VERIFIER, "not-a-challenge")).toBe(false);
    expect(isValidPkceChallenge("a".repeat(42))).toBe(false);
  });

  it("parses strict Authorization: Bearer headers", () => {
    expect(parseBearerHeader("Bearer snag_oa_at_abc")).toBe("snag_oa_at_abc");
    expect(parseBearerHeader("bearer snag_oa_at_abc")).toBe("snag_oa_at_abc");
    expect(parseBearerHeader("Bearer\tsnag_oa_at_abc")).toBe("snag_oa_at_abc");
    expect(parseBearerHeader("Basic abc")).toBeNull();
    expect(parseBearerHeader("Bearer")).toBeNull();
    expect(parseBearerHeader("Bearer ")).toBeNull();
    expect(parseBearerHeader("Bearer a b")).toBeNull();
    expect(parseBearerHeader(null)).toBeNull();
    expect(parseBearerHeader("")).toBeNull();
  });

  it("normalizes the only supported scope", () => {
    expect(normalizeScope(null)).toBe(OAUTH_SCOPE);
    expect(normalizeScope(undefined)).toBe(OAUTH_SCOPE);
    expect(normalizeScope("")).toBe(OAUTH_SCOPE);
    expect(normalizeScope("snag:read")).toBe("snag:read");
    expect(normalizeScope("  snag:read  ")).toBe("snag:read");
    expect(normalizeScope("snag:write")).toBeNull();
    expect(normalizeScope("snag:read snag:write")).toBeNull();
  });
});

describe("OAuth redirect URI and DCR validation", () => {
  it("accepts https anywhere and http only on loopback", () => {
    expect(isValidRedirectUri("https://client.example.com/callback")).toBe(true);
    expect(isValidRedirectUri("https://client.example.com:8443/cb?x=1")).toBe(true);
    expect(isValidRedirectUri("http://localhost:3000/cb")).toBe(true);
    expect(isValidRedirectUri("http://127.0.0.1:4800/cb")).toBe(true);
    expect(isValidRedirectUri("http://[::1]:4800/cb")).toBe(true);
    expect(isValidRedirectUri("http://client.example.com/cb")).toBe(false);
    expect(isValidRedirectUri("http://localhost.evil.com/cb")).toBe(false);
    expect(isValidRedirectUri("ftp://client.example.com/cb")).toBe(false);
    expect(isValidRedirectUri("javascript:alert(1)")).toBe(false);
    expect(isValidRedirectUri("https://client.example.com/cb#frag")).toBe(false);
    expect(isValidRedirectUri("https://client.example.com/cb#")).toBe(false);
    expect(isValidRedirectUri("https://user:pass@client.example.com/cb")).toBe(false);
    expect(isValidRedirectUri("https://client.example.com/cb ")).toBe(false);
    expect(isValidRedirectUri("/relative")).toBe(false);
    expect(isValidRedirectUri(`https://client.example.com/${"a".repeat(2000)}`)).toBe(false);
    expect(isValidRedirectUri(42)).toBe(false);
    expect(isValidRedirectUri(undefined)).toBe(false);
  });

  it("validates dynamic client registration metadata", () => {
    const ok = validateDcrRequest({
      client_name: "  Claude  ",
      redirect_uris: ["http://127.0.0.1:53682/callback"],
    });
    expect(ok).toEqual({
      ok: true,
      clientName: "Claude",
      redirectUris: ["http://127.0.0.1:53682/callback"],
    });

    expect(
      validateDcrRequest({ redirect_uris: ["https://client.example.com/cb"], client_name: "   " }),
    ).toEqual({
      ok: true,
      clientName: "MCP client",
      redirectUris: ["https://client.example.com/cb"],
    });
    expect(validateDcrRequest({ redirect_uris: ["https://client.example.com/cb"] })).toMatchObject({
      ok: true,
      clientName: "MCP client",
    });

    expect(validateDcrRequest({ redirect_uris: [] })).toMatchObject({
      ok: false,
      error: "invalid_redirect_uri",
    });
    expect(
      validateDcrRequest({
        redirect_uris: Array.from({ length: 6 }, (_, i) => `https://client.example.com/${i}`),
      }),
    ).toMatchObject({ ok: false, error: "invalid_redirect_uri" });
    expect(validateDcrRequest({ redirect_uris: ["http://evil.example.com/cb"] })).toMatchObject({
      ok: false,
      error: "invalid_redirect_uri",
    });
    expect(validateDcrRequest({ redirect_uris: "https://client.example.com/cb" })).toMatchObject({
      ok: false,
      error: "invalid_redirect_uri",
    });
    expect(
      validateDcrRequest({
        redirect_uris: ["https://client.example.com/cb"],
        client_name: "x".repeat(101),
      }),
    ).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(
      validateDcrRequest({
        redirect_uris: ["https://client.example.com/cb"],
        client_name: 123,
      }),
    ).toMatchObject({ ok: false, error: "invalid_client_metadata" });
    expect(validateDcrRequest(null)).toMatchObject({ ok: false });
  });

  it("validates the safe post-login next path", () => {
    expect(safeAuthNext("/oauth/authorize?client_id=abc&state=1")).toBe(
      "/oauth/authorize?client_id=abc&state=1",
    );
    expect(safeAuthNext("/oauth/authorize")).toBe("/oauth/authorize");
    expect(safeAuthNext("/sessions")).toBeNull();
    expect(safeAuthNext("/oauth/authorize/../sessions")).toBeNull();
    expect(safeAuthNext("//evil.example/oauth/authorize")).toBeNull();
    expect(safeAuthNext("https://evil.example/oauth/authorize")).toBeNull();
    expect(safeAuthNext("/oauth/authorize\\..\\evil")).toBeNull();
    expect(safeAuthNext("/oauth/authorize\nSet-Cookie: x")).toBeNull();
    expect(safeAuthNext("")).toBeNull();
    expect(safeAuthNext(null)).toBeNull();
    expect(safeAuthNext(`/oauth/authorize?x=${"a".repeat(2100)}`)).toBeNull();
  });
});

describe("OAuth consent token and HTML", () => {
  it("round-trips a signed consent token and rejects tampering or expiry", async () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    const payload = {
      client_id: "snag_oauth_abc",
      redirect_uri: "http://127.0.0.1:53682/callback",
      code_challenge: pkceChallengeForVerifier(VERIFIER),
      scope: OAUTH_SCOPE,
      resource: "https://snag.example.com/mcp",
      state: "state-123",
      userId: "user-a",
    };
    const token = await signConsentToken(payload);
    expect(await verifyConsentToken(token)).toEqual(payload);
    expect(await verifyConsentToken(`${token.slice(0, -2)}xx`)).toBeNull();
    expect(await verifyConsentToken("not-a-jwt")).toBeNull();
    const expired = await signConsentToken(payload, -10);
    expect(await verifyConsentToken(expired)).toBeNull();
    vi.stubEnv("SESSION_SECRET", "another-session-secret-that-is-at-least-32-bytes");
    expect(await verifyConsentToken(token)).toBeNull();
  });

  it("escapes HTML in the consent and error pages", () => {
    expect(escapeHtml(`<script>"x"&'y'</script>`)).toBe(
      "&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;",
    );
    const html = renderConsentPage({
      clientName: `<img src=x onerror=alert(1)>`,
      redirectUri: "https://client.example.com/cb?x=<y>",
      email: `user<@>example.com`,
      scope: OAUTH_SCOPE,
      consentToken: `token"><script>`,
    });
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("user&lt;@&gt;example.com");
    expect(html).toContain(
      "Read your Snag QA sessions, issues, transcripts, screenshots and recordings",
    );
    expect(html).toContain("client.example.com");
    expect(html).toContain(`value="token&quot;&gt;&lt;script&gt;"`);
    expect(html).not.toContain("<script");
    const error = renderOAuthErrorPage("<b>Bad</b>", "<script>x</script>");
    expect(error).not.toContain("<script>x");
    expect(error).toContain("&lt;b&gt;Bad&lt;/b&gt;");
  });
});

describe("OAuth metadata and signed file URLs", () => {
  it("builds protected-resource and authorization-server metadata", () => {
    const base = "https://snag.example.com";
    expect(protectedResourceMetadata(base)).toEqual({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: ["snag:read"],
      bearer_methods_supported: ["header"],
      resource_name: "Snag",
    });
    expect(authorizationServerMetadata(base)).toEqual({
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["snag:read"],
    });
    expect(bearerChallenge(base)).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
    );
    expect(OAUTH_ACCESS_TOKEN_TTL_SECONDS).toBe(3600);
    expect(OAUTH_REFRESH_TOKEN_TTL_SECONDS).toBe(30 * 24 * 60 * 60);
  });

  it("signs and verifies short-lived file URLs, rejecting tampering and expiry", () => {
    vi.stubEnv("SESSION_SECRET", SECRET);
    const path = `${UUID}/media/video.webm`;
    const now = 1_700_000_000_000;
    const { expires, sig } = signFileUrl(path, now);
    expect(expires).toBe(Math.floor(now / 1000) + 3600);
    expect(verifyFileSignature(path, String(expires), sig, now)).toBe(true);
    expect(verifyFileSignature(path, String(expires), sig, now + 3600 * 1000)).toBe(false);
    expect(verifyFileSignature(`${UUID}/media/other.webm`, String(expires), sig, now)).toBe(false);
    expect(verifyFileSignature(path, String(expires + 1), sig, now)).toBe(false);
    expect(verifyFileSignature(path, String(expires), `${sig.slice(0, -1)}x`, now)).toBe(false);
    expect(verifyFileSignature(path, null, sig, now)).toBe(false);
    expect(verifyFileSignature(path, String(expires), null, now)).toBe(false);
    expect(verifyFileSignature(path, "not-a-number", sig, now)).toBe(false);

    const url = new URL(buildSignedFileUrl("https://snag.example.com", path, now));
    expect(url.pathname).toBe(`/api/files/${path}`);
    expect(url.searchParams.get("expires")).toBe(String(expires));
    expect(
      verifyFileSignature(path, url.searchParams.get("expires"), url.searchParams.get("sig"), now),
    ).toBe(true);
    vi.stubEnv("SESSION_SECRET", "another-session-secret-that-is-at-least-32-bytes");
    expect(verifyFileSignature(path, String(expires), sig, now)).toBe(false);
  });
});

describe("MCP tool schemas", () => {
  it("exposes exactly the read-only v1 tool set", () => {
    expect(MCP_TOOL_NAMES).toEqual([
      "list_sessions",
      "get_session",
      "get_issues",
      "get_sightings",
      "get_questions",
      "get_markers",
      "get_transcript",
      "get_media",
      "get_screenshot",
    ]);
    for (const name of MCP_TOOL_NAMES) {
      expect(name).not.toMatch(/(create|write|update|delete|revoke|export|send|remove)/);
    }
  });

  it("never accepts a user_id argument and strips unknown fields", () => {
    const minimalInputs: Record<string, Record<string, unknown>> = {
      list_sessions: {},
      get_session: { session_id: UUID },
      get_issues: {},
      get_sightings: {},
      get_questions: { session_id: UUID },
      get_markers: { session_id: UUID },
      get_transcript: { session_id: UUID },
      get_media: { session_id: UUID },
      get_screenshot: { path: `${UUID}/shots/a.png` },
    };
    for (const name of MCP_TOOL_NAMES) {
      const schema = MCP_TOOL_INPUT_SCHEMAS[name];
      const keys = Object.keys(schema.shape);
      expect(keys).not.toContain("user_id");
      expect(keys).not.toContain("userId");
      const parsed = schema.safeParse({ ...minimalInputs[name], user_id: "someone-else" });
      expect(parsed.success).toBe(true);
      if (parsed.success) expect("user_id" in parsed.data).toBe(false);
    }
  });

  it("validates UUIDs, enums, limits and defaults", () => {
    expect(MCP_TOOL_INPUT_SCHEMAS.get_session.safeParse({ session_id: "nope" }).success).toBe(
      false,
    );
    const uppercaseSession = MCP_TOOL_INPUT_SCHEMAS.get_session.parse({
      session_id: UUID.toUpperCase(),
    });
    expect(uppercaseSession.session_id).toBe(UUID);
    const uppercaseSightings = MCP_TOOL_INPUT_SCHEMAS.get_sightings.parse({
      session_id: UUID.toUpperCase(),
      issue_id: UUID.toUpperCase(),
    });
    expect(uppercaseSightings.session_id).toBe(UUID);
    expect(uppercaseSightings.issue_id).toBe(UUID);
    const screenshotPath = `${UUID.toUpperCase()}/shots/Shot.PNG`;
    expect(MCP_TOOL_INPUT_SCHEMAS.get_screenshot.parse({ path: screenshotPath }).path).toBe(
      screenshotPath,
    );
    const defaults = MCP_TOOL_INPUT_SCHEMAS.list_sessions.parse({});
    expect(defaults).toMatchObject({ limit: 20, offset: 0, order: "newest" });
    expect(MCP_TOOL_INPUT_SCHEMAS.list_sessions.safeParse({ limit: 0 }).success).toBe(false);
    expect(MCP_TOOL_INPUT_SCHEMAS.list_sessions.safeParse({ limit: 51 }).success).toBe(false);
    expect(MCP_TOOL_INPUT_SCHEMAS.list_sessions.safeParse({ status: "deleted" }).success).toBe(
      false,
    );
    expect(MCP_TOOL_INPUT_SCHEMAS.get_issues.parse({}).limit).toBe(50);
    expect(MCP_TOOL_INPUT_SCHEMAS.get_issues.safeParse({ limit: 101 }).success).toBe(false);
    expect(
      MCP_TOOL_INPUT_SCHEMAS.get_issues.safeParse({ type: "functional", severity: "high" }).success,
    ).toBe(true);
    expect(MCP_TOOL_INPUT_SCHEMAS.get_issues.safeParse({ severity: "urgent" }).success).toBe(false);
    expect(MCP_TOOL_INPUT_SCHEMAS.get_transcript.parse({ session_id: UUID })).toMatchObject({
      limit: 200,
      offset: 0,
    });
    expect(
      MCP_TOOL_INPUT_SCHEMAS.get_transcript.safeParse({ session_id: UUID, start_ms: -1 }).success,
    ).toBe(false);
    expect(
      MCP_TOOL_INPUT_SCHEMAS.get_transcript.safeParse({ session_id: UUID, end_ms: 2_147_483_648 })
        .success,
    ).toBe(false);
    expect(
      MCP_TOOL_INPUT_SCHEMAS.get_transcript.parse({
        session_id: UUID,
        start_ms: 0,
        end_ms: 2_147_483_647,
      }),
    ).toMatchObject({ start_ms: 0, end_ms: 2_147_483_647 });
    expect(MCP_TOOL_INPUT_SCHEMAS.get_screenshot.safeParse({ path: "" }).success).toBe(false);
  });
});

describe("OAuth HTTP safety without a database", () => {
  it("serves OAuth metadata on GET/HEAD and rejects other methods", async () => {
    vi.stubEnv("APP_URL", "https://snag.example.com");
    const protectedUrl = new URL("https://snag.example.com/.well-known/oauth-protected-resource");
    const prm = await handleOAuthRequest(new Request(protectedUrl), protectedUrl);
    expect(prm?.status).toBe(200);
    expect(prm?.headers.get("cache-control")).toBe("no-store");
    expect(await prm?.json()).toMatchObject({
      resource: "https://snag.example.com/mcp",
      authorization_servers: ["https://snag.example.com"],
    });
    const prmPath = new URL("https://snag.example.com/.well-known/oauth-protected-resource/mcp");
    expect((await handleOAuthRequest(new Request(prmPath), prmPath))?.status).toBe(200);

    const asUrl = new URL("https://snag.example.com/.well-known/oauth-authorization-server");
    const asMeta = await handleOAuthRequest(new Request(asUrl), asUrl);
    expect(await asMeta?.json()).toMatchObject({
      issuer: "https://snag.example.com",
      authorization_endpoint: "https://snag.example.com/oauth/authorize",
      token_endpoint: "https://snag.example.com/oauth/token",
    });
    const asPath = new URL("https://snag.example.com/.well-known/oauth-authorization-server/mcp");
    expect((await handleOAuthRequest(new Request(asPath), asPath))?.status).toBe(200);

    const head = await handleOAuthRequest(
      new Request(protectedUrl, { method: "HEAD" }),
      protectedUrl,
    );
    expect(head?.status).toBe(200);
    expect(await head?.text()).toBe("");
    const post = await handleOAuthRequest(
      new Request(protectedUrl, { method: "POST" }),
      protectedUrl,
    );
    expect(post?.status).toBe(405);
    expect(post?.headers.get("allow")).toBe("GET, HEAD");
  });

  it("validates DCR requests before touching the database", async () => {
    const url = new URL("http://localhost:3000/oauth/register");
    const badRedirect = await handleOAuthRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["http://evil.example.com/cb"] }),
      }),
      url,
    );
    expect(badRedirect?.status).toBe(400);
    expect(await badRedirect?.json()).toMatchObject({ error: "invalid_redirect_uri" });
    expect(badRedirect?.headers.get("cache-control")).toBe("no-store");

    const badJson = await handleOAuthRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      }),
      url,
    );
    expect(badJson?.status).toBe(400);
    expect(await badJson?.json()).toMatchObject({ error: "invalid_client_metadata" });

    const wrongType = await handleOAuthRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      }),
      url,
    );
    expect(wrongType?.status).toBe(415);

    const get = await handleOAuthRequest(new Request(url), url);
    expect(get?.status).toBe(405);

    const tooBig = await handleOAuthRequest(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "x".repeat(16 * 1024 + 1),
      }),
      url,
    );
    expect(tooBig?.status).toBe(413);
  });

  it("returns OAuth JSON errors for malformed token/revoke requests without a database", async () => {
    const tokenUrl = new URL("http://localhost:3000/oauth/token");
    const wrongType = await handleOAuthRequest(
      new Request(tokenUrl, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "grant_type=authorization_code",
      }),
      tokenUrl,
    );
    expect(wrongType?.status).toBe(400);
    expect(wrongType?.headers.get("pragma")).toBe("no-cache");
    expect(wrongType?.headers.get("cache-control")).toBe("no-store");
    expect(await wrongType?.json()).toMatchObject({ error: "invalid_request" });

    const missingGrant = await handleOAuthRequest(
      new Request(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "client_id=abc",
      }),
      tokenUrl,
    );
    expect(missingGrant?.status).toBe(400);
    expect(await missingGrant?.json()).toMatchObject({ error: "invalid_request" });

    const get = await handleOAuthRequest(new Request(tokenUrl), tokenUrl);
    expect(get?.status).toBe(405);
    expect(get?.headers.get("allow")).toBe("POST");

    const revokeUrl = new URL("http://localhost:3000/oauth/revoke");
    const revokeGet = await handleOAuthRequest(new Request(revokeUrl), revokeUrl);
    expect(revokeGet?.status).toBe(405);
    expect(revokeGet?.headers.get("allow")).toBe("POST");
    const missingToken = await handleOAuthRequest(
      new Request(revokeUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "",
      }),
      revokeUrl,
    );
    expect(missingToken?.status).toBe(400);
    expect(await missingToken?.json()).toMatchObject({ error: "invalid_request" });
  });

  it("rejects non-POST /mcp with 405 Allow: POST and no-store", async () => {
    for (const method of ["GET", "DELETE"]) {
      const response = await handleMcpRequest(
        new Request("http://localhost:3000/mcp", { method }),
        new URL("http://localhost:3000/mcp"),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).not.toMatch(/stack|password/i);
    }
  });

  it("rejects a foreign Origin with 403 before touching auth", async () => {
    vi.stubEnv("APP_URL", "https://snag.example.com");
    const response = await handleMcpRequest(
      new Request("http://localhost:3000/mcp", {
        method: "POST",
        headers: { origin: "https://evil.example.com", "content-type": "application/json" },
        body: "{}",
      }),
      new URL("http://localhost:3000/mcp"),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("requires OAuth bearer auth with WWW-Authenticate resource_metadata", async () => {
    vi.stubEnv("APP_URL", "https://snag.example.com");
    const secret = "super-secret-deepseek-key-xyz";
    vi.stubEnv("DEEPSEEK_API_KEY", secret);
    for (const headers of [
      { origin: "http://localhost:3000" },
      { origin: "https://snag.example.com", authorization: "Basic abc" },
      { origin: "https://snag.example.com", authorization: "Bearer " },
    ]) {
      const response = await handleMcpRequest(
        new Request("http://localhost:3000/mcp", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: "{}",
        }),
        new URL("http://localhost:3000/mcp"),
      );
      const expected = headers.origin === "https://snag.example.com" ? 401 : 403;
      expect(response.status).toBe(expected);
      if (expected === 401) {
        expect(response.headers.get("www-authenticate")).toBe(
          'Bearer resource_metadata="https://snag.example.com/.well-known/oauth-protected-resource"',
        );
      }
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(text).not.toContain(secret);
      expect(text).not.toMatch(/invalid token|expired|revoked|database/i);
    }
  });

  it("rejects an unknown Origin header on consent POST", async () => {
    const url = new URL("http://localhost:3000/oauth/authorize");
    const response = await handleOAuthRequest(
      new Request(url, {
        method: "POST",
        headers: {
          origin: "https://evil.example.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "decision=allow",
      }),
      url,
    );
    expect(response?.status).toBe(403);
    expect(response?.headers.get("x-frame-options")).toBe("DENY");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
