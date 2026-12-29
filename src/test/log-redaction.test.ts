// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  MAX_ATTR_ARRAY_ITEMS,
  MAX_ATTR_KEYS,
  MAX_ATTR_STRING_CHARS,
  MAX_MESSAGE_CHARS,
  REDACTED,
  REDACTED_EMAIL,
  REDACTED_JWT,
  REDACTED_PHONE,
  redactAttrs,
  redactText,
  redactValueForLog,
} from "@/lib/log-redaction";
import { normalizeLogEvent, parseLogPayload } from "@/lib/log-schema";

describe("log text redaction", () => {
  it("scrubs bearer/basic credentials and auth/cookie header fragments", () => {
    expect(redactText("call failed with Bearer abcdef1234567890")).toBe(
      `call failed with Bearer ${REDACTED}`,
    );
    expect(redactText("Basic dXNlcjpwYXNzd29yZA==")).toBe(`Basic ${REDACTED}`);
    expect(redactText("Authorization: Bearer abcdef123456")).toBe(`Authorization: ${REDACTED}`);
    expect(redactText("Cookie: session=abc; theme=dark")).toBe(`Cookie: ${REDACTED}`);
    expect(redactText('headers {"set-cookie":"sid=xyz"}')).not.toContain("sid=xyz");
    expect(redactText("x-api-key: supersecret")).not.toContain("supersecret");
  });

  it("scrubs JWTs, provider tokens and Snag ingest tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijkl";
    expect(redactText(`token ${jwt} leaked`)).toBe(`token ${REDACTED_JWT} leaked`);
    const secrets = [
      "sk-1234567890abcdefghij",
      "ghp_1234567890abcdefghijklmnop",
      "github_pat_1234567890abcdefghij_abcdefghij",
      "glpat-1234567890abcdefgh",
      "xoxb-1234567890-abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "AIzaSyA1234567890abcdefghijklmnopqrs",
      "sk_live_1234567890abcdefghij",
      "snag_ing_1234567890abcdefghijklmnopqrstuvwxyz",
    ];
    for (const secret of secrets) {
      const redacted = redactText(`secret is ${secret} here`);
      expect(redacted, secret).not.toContain(secret);
      expect(redacted, secret).toContain(REDACTED);
    }
  });

  it("scrubs URL userinfo, sensitive query params, emails and phone-like values", () => {
    const url = redactText("GET https://alice:hunter2@api.example.com/orders?token=abc123&x=1");
    expect(url).not.toContain("alice");
    expect(url).not.toContain("hunter2");
    expect(url).not.toContain("abc123");
    expect(url).toContain("/orders?token=[REDACTED]&x=1");
    expect(redactText("contact jane.doe@example.com now")).toBe(`contact ${REDACTED_EMAIL} now`);
    expect(redactText("call +1 (555) 123-4567")).toBe(`call ${REDACTED_PHONE}`);
    expect(redactText("call 555-123-4567")).toBe(`call ${REDACTED_PHONE}`);
    // Ordinary dates and short numbers are not phone numbers.
    expect(redactText("at 2026-12-29T10:00:00Z port 8080")).toBe(
      "at 2026-12-29T10:00:00Z port 8080",
    );
  });
});

describe("log attribute redaction", () => {
  it("drops sensitive and body keys while keeping safe values", () => {
    const attrs = redactAttrs({
      status: 500,
      url: "https://app.example/checkout",
      authorization: "Bearer nope",
      cookie: "sid=1",
      "set-cookie": "sid=2",
      password: "p",
      access_token: "t",
      secret: "s",
      api_key: "k",
      apiKey: "k2",
      "x-api-key": "k3",
      "x-snag-ingest-key": "k4",
      body: "request body",
      requestBody: { a: 1 },
      responseBody: "response body",
      payload: { b: 2 },
      headers: {
        authorization: "Bearer header-secret",
        cookie: "session=header-cookie",
        "content-type": "application/json",
        "x-request-id": "req-1",
      },
      user: { email: "jane@example.com", name: "Jane" },
      note: "token sk-1234567890abcdefghij",
    });
    expect(attrs).toEqual({
      status: 500,
      url: "https://app.example/checkout",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req-1",
      },
      user: { email: REDACTED_EMAIL, name: "Jane" },
      note: `token ${REDACTED}`,
    });
  });

  it("caps keys, string length, arrays and depth", () => {
    const big: Record<string, number> = {};
    for (let i = 0; i < 100; i++) big[`k${i}`] = i;
    const attrs = redactAttrs({
      long: "a".repeat(MAX_ATTR_STRING_CHARS + 500),
      list: Array.from({ length: MAX_ATTR_ARRAY_ITEMS + 20 }, (_, i) => i),
      deep: { a: { b: { c: { d: { e: "too deep" } } } } },
      ...big,
    });
    expect(attrs).toBeDefined();
    expect(Object.keys(attrs ?? {}).length).toBeLessThanOrEqual(MAX_ATTR_KEYS);
    expect(String(attrs?.["long"]).length).toBe(MAX_ATTR_STRING_CHARS);
    expect((attrs?.["list"] as unknown[]).length).toBe(MAX_ATTR_ARRAY_ITEMS);
    expect(JSON.stringify(attrs)).not.toContain("too deep");
  });

  it("ignores non-object attrs and handles non-finite numbers", () => {
    expect(redactAttrs("not-an-object")).toBeUndefined();
    expect(redactAttrs(["array"])).toBeUndefined();
    expect(redactValueForLog({ n: Number.NaN, ok: true })).toEqual({ n: null, ok: true });
  });
});

describe("event normalization applies redaction before storage", () => {
  it("redacts message and attrs, ignores client atMs, and truncates long messages", () => {
    const event = normalizeLogEvent(
      {
        ts: "2026-12-29T10:15:30.000Z",
        level: "FATAL",
        source: "network",
        message: `Bearer secret-secret-secret ${"x".repeat(MAX_MESSAGE_CHARS + 100)}`,
        atMs: 999999,
        attrs: { password: "p", ok: "fine" },
        extra: "ignored",
      },
      {
        receivedAt: "2026-12-29T10:15:31.000Z",
        clock: {
          startedAt: "2026-12-29T10:15:00.000Z",
          stoppedAt: null,
          pauses: [],
        },
        defaultSource: "browser",
      },
    );
    expect(event).not.toBeNull();
    expect(event?.level).toBe("error");
    expect(event?.source).toBe("network");
    expect(event?.atMs).toBe(30000);
    expect(event?.message.startsWith(`Bearer ${REDACTED} `)).toBe(true);
    expect(event?.message.length).toBe(MAX_MESSAGE_CHARS);
    expect(event?.attrs).toEqual({ ok: "fine" });
    expect(JSON.stringify(event)).not.toContain("999999");
    expect(JSON.stringify(event)).not.toContain("password");
  });

  it("rejects events without a valid ts or message", () => {
    const context = {
      receivedAt: "2026-12-29T10:15:31.000Z",
      clock: null,
      defaultSource: "custom" as const,
    };
    expect(normalizeLogEvent({ ts: "nope", message: "x" }, context)).toBeNull();
    expect(normalizeLogEvent({ ts: 1798452930000 }, context)).toBeNull();
    expect(normalizeLogEvent({ ts: 1798452930000, message: "ok" }, context)?.level).toBe("info");
  });

  it("counts rejected NDJSON lines and JSON array entries", () => {
    const context = {
      receivedAt: "2026-12-29T10:15:31.000Z",
      clock: null,
      defaultSource: "server" as const,
    };
    const ndjson = parseLogPayload(
      [
        JSON.stringify({ ts: "2026-12-29T10:15:29.000Z", level: "warn", message: "one" }),
        "not json",
        "",
        JSON.stringify({ ts: "bad", message: "bad ts" }),
        JSON.stringify({ ts: "2026-12-29T10:15:30Z", level: "warning", message: "two" }),
      ].join("\n"),
      "ndjson",
      context,
    );
    expect(ndjson.events.map((e) => e.message)).toEqual(["one", "two"]);
    expect(ndjson.events[1]?.level).toBe("warn");
    expect(ndjson.events[1]?.source).toBe("server");
    expect(ndjson.events[0]?.atMs).toBeNull();
    expect(ndjson.rejected).toBe(2);
    expect(ndjson.firstTs).toBe("2026-12-29T10:15:29.000Z");
    expect(ndjson.lastTs).toBe("2026-12-29T10:15:30.000Z");

    const json = parseLogPayload(
      JSON.stringify([
        { ts: 1000, message: "a" },
        { ts: "bad", message: "b" },
        { ts: 2000, message: "c" },
      ]),
      "json",
      context,
    );
    expect(json.events).toHaveLength(2);
    expect(json.rejected).toBe(1);
    expect(json.firstTs).toBe("1970-01-01T00:00:01.000Z");
    expect(json.lastTs).toBe("1970-01-01T00:00:02.000Z");
  });
});
