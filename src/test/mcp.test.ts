// @vitest-environment node
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MCP_TOKEN_PREFIX,
  generateMcpToken,
  hashMcpToken,
  parseBearerHeader,
} from "@/lib/mcp-tokens.server";
import {
  MCP_TOOL_INPUT_SCHEMAS,
  MCP_TOOL_NAMES,
  handleMcpRequest,
  isAllowedMcpOrigin,
} from "@/lib/mcp.server";

const UUID = "11111111-2222-4333-8444-555555555555";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("MCP tokens", () => {
  it("generates snag_mcp_ tokens with sha256 hashes and non-secret hints", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const { token, hash, hint } = generateMcpToken();
      expect(token.startsWith(MCP_TOKEN_PREFIX)).toBe(true);
      const secret = token.slice(MCP_TOKEN_PREFIX.length);
      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(secret).not.toContain("=");
      expect(hash).toBe(createHash("sha256").update(token, "utf8").digest("hex"));
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hash).not.toContain(secret);
      expect(hint.startsWith(`${MCP_TOKEN_PREFIX}${secret.slice(0, 4)}`)).toBe(true);
      expect(hint.endsWith("…")).toBe(true);
      expect(hint).not.toContain(secret);
      expect(hint.length).toBeLessThan(token.length);
      expect(seen.has(token)).toBe(false);
      seen.add(token);
    }
    expect(hashMcpToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("parses strict Authorization: Bearer headers", () => {
    expect(parseBearerHeader("Bearer snag_mcp_abc")).toBe("snag_mcp_abc");
    expect(parseBearerHeader("bearer snag_mcp_abc")).toBe("snag_mcp_abc");
    expect(parseBearerHeader("Bearer\tsnag_mcp_abc")).toBe("snag_mcp_abc");
    expect(parseBearerHeader("Basic abc")).toBeNull();
    expect(parseBearerHeader("Bearer")).toBeNull();
    expect(parseBearerHeader("Bearer ")).toBeNull();
    expect(parseBearerHeader("Bearer a b")).toBeNull();
    expect(parseBearerHeader(null)).toBeNull();
    expect(parseBearerHeader("")).toBeNull();
  });
});

describe("MCP origin protection", () => {
  it("allows no Origin, matching origins, and rejects others", () => {
    expect(isAllowedMcpOrigin(null, "https://snag.example.com")).toBe(true);
    expect(isAllowedMcpOrigin("https://snag.example.com", "https://snag.example.com")).toBe(true);
    expect(isAllowedMcpOrigin("https://snag.example.com/", "https://snag.example.com")).toBe(true);
    expect(isAllowedMcpOrigin("https://evil.example.com", "https://snag.example.com")).toBe(false);
    expect(isAllowedMcpOrigin("http://snag.example.com", "https://snag.example.com")).toBe(false);
    expect(isAllowedMcpOrigin("null", "https://snag.example.com")).toBe(false);
    expect(isAllowedMcpOrigin("not a url", "https://snag.example.com")).toBe(false);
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

describe("MCP HTTP endpoint safety without a database", () => {
  it("rejects non-POST with 405 Allow: POST and no-store", async () => {
    for (const method of ["GET", "DELETE"]) {
      const response = await handleMcpRequest(
        new Request("http://localhost:3000/mcp", { method }),
        new URL("http://localhost:3000/mcp"),
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.text();
      expect(body).not.toMatch(/snag_mcp_|stack|password/i);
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
    expect(await response.text()).not.toContain("snag_mcp_");
  });

  it("requires a bearer token with 401 + WWW-Authenticate and no detail", async () => {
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
      // The first request has a mismatched Origin (request origin vs APP_URL) => 403.
      const expected = headers.origin === "https://snag.example.com" ? 401 : 403;
      expect(response.status).toBe(expected);
      if (expected === 401) {
        expect(response.headers.get("www-authenticate")).toBe("Bearer");
      }
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(text).not.toContain(secret);
      expect(text).not.toMatch(/invalid token|expired|revoked|database/i);
    }
  });
});

describe("MCP stdio bridge", () => {
  it("forwards JSON-RPC lines with bearer auth and ignores 202 responses", async () => {
    const token = "snag_mcp_test_token_should_not_be_printed";
    const received: { auth: string | undefined; body: string }[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ auth: req.headers.authorization, body });
        const message = JSON.parse(body) as { id?: number | string; method?: string };
        if (message.id === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
        } else if (message.id === undefined || message.id === 2) {
          res.writeHead(202);
          res.end();
        } else if (message.id === 3) {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("internal secret stack trace");
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 4, result: {} })}\n\n`,
          );
        }
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test server address");
    const url = `http://127.0.0.1:${address.port}/mcp`;

    const child = spawn(process.execPath, [resolve(process.cwd(), "src/mcp/stdio.mjs")], {
      env: { ...process.env, SNAG_MCP_URL: url, SNAG_MCP_TOKEN: token },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const exitCode = await new Promise<number | null>((resolveExit) => {
      child.on("close", resolveExit);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" })}\n`);
      child.stdin.end();
    });
    server.close();

    expect(exitCode).toBe(0);
    const lines = stdout
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { id: number; result?: unknown; error?: { message: string } },
      );
    expect(lines.map((line) => line.id)).toEqual([1, 3, 4]);
    expect(lines[0]?.result).toEqual({ ok: true });
    expect(lines[1]?.error?.message).toContain("HTTP 500");
    expect(lines[1]?.error?.message).not.toContain("secret");
    expect(lines[2]?.result).toEqual({});
    expect(received).toHaveLength(4);
    expect(received.every((item) => item.auth === `Bearer ${token}`)).toBe(true);
    expect(stdout).not.toContain(token);
    expect(stdout).not.toContain("Authorization");
    expect(stderr).not.toContain(token);
    expect(stderr).not.toContain("Authorization");
  }, 15000);
});
