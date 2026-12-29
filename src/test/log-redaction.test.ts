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
  isSensitiveAttrKey,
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
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcdefghijkl"].join(".");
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
    expect(redactText("call 5551234567")).toBe(`call ${REDACTED_PHONE}`);
    expect(redactText("call (555) 123 4567")).toBe(`call ${REDACTED_PHONE}`);
    // Ordinary dates, short numbers and 13-digit epoch ids are not phone numbers.
    expect(redactText("at 2026-12-29T10:00:00Z port 8080")).toBe(
      "at 2026-12-29T10:00:00Z port 8080",
    );
    expect(redactText("ts 1798452930456 ok")).toBe("ts 1798452930456 ok");
  });

  it("scrubs credential assignments and JSON key/value forms", () => {
    const cases: [string, string][] = [
      ["password=hunter2", "password=[REDACTED]"],
      ['{"password":"hunter2"}', '{"password":"[REDACTED]"}'],
      ['{"token":"tok-raw-value"}', '{"token":"[REDACTED]"}'],
      ['{"api_key":"api-raw-value"}', '{"api_key":"[REDACTED]"}'],
      ["client_secret: topsecretvalue", "client_secret: [REDACTED]"],
      ["token=tokvalue123", "token=[REDACTED]"],
      ["secret=secretvalue", "secret=[REDACTED]"],
      ['"refresh_token": "refresh-value"', '"refresh_token": "[REDACTED]"'],
      ['payload={"password":"nested-secret"} ok=1', 'payload={"password":"[REDACTED]"} ok=1'],
      [
        '{"config":{"aws_secret_access_key":"aws-secret"}}',
        '{"config":{"aws_secret_access_key":"[REDACTED]"}}',
      ],
      ["Cookie: theme=dark; session=SECRETCOOKIE123", "Cookie: [REDACTED]"],
      [
        "request failed Cookie: theme=dark; session=SECRETCOOKIE123",
        "request failed Cookie: [REDACTED]",
      ],
      ["Set-Cookie: a=1; b=SECRETCOOKIE456", "Set-Cookie: [REDACTED]"],
      [
        'callback headers {"set-cookie":"sid=SECRET789; path=/"}',
        'callback headers {"set-cookie":"[REDACTED]"}',
      ],
      ["x-api-key: raw-api-key-value", "x-api-key: [REDACTED]"],
      ["password = value-with-quotes", "password = [REDACTED]"],
      ['password = "value with spaces" ok', 'password = "[REDACTED]" ok'],
    ];
    for (const [input, expected] of cases) {
      const redacted = redactText(input);
      expect(redacted, input).not.toMatch(
        /hunter2|tok-raw-value|api-raw-value|topsecretvalue|tokvalue123|secretvalue|refresh-value|nested-secret|aws-secret|SECRETCOOKIE|SECRET789|raw-api-key-value|value-with-quotes|value with spaces/,
      );
      expect(redacted, input).toBe(expected);
    }
    // Cookie header values leak no cookie pair even after the first semicolon.
    const inlineCookie = redactText("request failed Cookie: theme=dark; session=SECRETCOOKIE123");
    expect(inlineCookie).not.toContain("theme=dark");
    expect(inlineCookie).not.toContain("SECRETCOOKIE123");
  });

  it("scrubs escaped JSON strings and nested arrays/objects without leaking fragments", () => {
    const cases: [string, string, string[]][] = [
      [
        'login failed payload="{\\"password\\":\\"hunter2\\"}"',
        'login failed payload="{\\"password\\":\\"[REDACTED]\\"}"',
        ["hunter2"],
      ],
      [
        '{"user":"{\\"client_secret\\":\\"LIVE_SECRET\\"}"}',
        '{"user":"{\\"client_secret\\":\\"[REDACTED]\\"}"}',
        ["LIVE_SECRET"],
      ],
      [
        'login failed {"password":["hunter2","other"]}',
        'login failed {"password":"[REDACTED]"}',
        ["hunter2", "other"],
      ],
      [
        '{"password":{"a":"hunter2","b":["x"]},"ok":1}',
        '{"password":"[REDACTED]","ok":1}',
        ["hunter2"],
      ],
      [
        '{"password":["a,b","c]d","e\\"f"],"ok":true}',
        '{"password":"[REDACTED]","ok":true}',
        ["a,b", "c]d", 'e\\"f'],
      ],
      [
        '{"password":123,"token":false,"secret":null,"ok":"keep"}',
        '{"password":"[REDACTED]","token":"[REDACTED]","secret":"[REDACTED]","ok":"keep"}',
        ["123", "false", "null"],
      ],
      [
        'payload="{\\"aws_secret_access_key\\":\\"aws-secret\\",\\"client_secret\\":\\"client-secret\\",\\"ok\\":1}"',
        'payload="{\\"aws_secret_access_key\\":\\"[REDACTED]\\",\\"client_secret\\":\\"[REDACTED]\\",\\"ok\\":1}"',
        ["aws-secret", "client-secret"],
      ],
      [
        'payload="{\\"password\\":\\"hunter2\\",\\"api_key\\":\\"api-secret\\",\\"token\\":\\"tok-secret\\"}" other="{\\"password\\":\\"other-secret\\"}"',
        'payload="{\\"password\\":\\"[REDACTED]\\",\\"api_key\\":\\"[REDACTED]\\",\\"token\\":\\"[REDACTED]\\"}" other="{\\"password\\":\\"[REDACTED]\\"}"',
        ["hunter2", "api-secret", "tok-secret", "other-secret"],
      ],
    ];
    for (const [input, expected, secrets] of cases) {
      const redacted = redactText(input);
      for (const secret of secrets) expect(redacted, `${input} -> ${secret}`).not.toContain(secret);
      expect(redacted, input).toBe(expected);
    }

    // Escaped JSON nested three levels deep remains valid JSON and is redacted at the leaf.
    const leaf = JSON.stringify({ password: "deep-secret", ok: 1 });
    const level2 = JSON.stringify({ inner: leaf });
    const level3 = JSON.stringify({ outer: level2 });
    const redactedDeep = redactText(level3);
    expect(redactedDeep).not.toContain("deep-secret");
    const parsed = JSON.parse(redactedDeep) as { outer: string };
    const parsedInner = JSON.parse(parsed.outer) as { inner: string };
    expect(JSON.parse(parsedInner.inner)).toEqual({ password: "[REDACTED]", ok: 1 });

    // Valid outer JSON stays parseable after nested escaping is rewritten.
    for (const input of [
      '{"user":"{\\"client_secret\\":\\"LIVE_SECRET\\"}"}',
      '{"password":["a,b","c]d","e\\"f"],"ok":true}',
    ]) {
      expect(() => JSON.parse(redactText(input))).not.toThrow();
    }
    expect(JSON.parse(redactText('{"user":"{\\"client_secret\\":\\"LIVE_SECRET\\"}"}'))).toEqual({
      user: '{"client_secret":"[REDACTED]"}',
    });
  });

  it("scrubs raw backslash-escaped JSON/assignments and escaped fragments in outer JSON", () => {
    const cases: [string, string, string[]][] = [
      [
        String.raw`{\"password\":\"hunter2\"}`,
        String.raw`{\"password\":\"[REDACTED]\"}`,
        ["hunter2"],
      ],
      [
        String.raw`payload={\"client_secret\":\"LIVE_SECRET\"}`,
        String.raw`payload={\"client_secret\":\"[REDACTED]\"}`,
        ["LIVE_SECRET"],
      ],
      [
        String.raw`{\"password\":[\"hunter2\",\"other\"],\"ok\":1}`,
        String.raw`{\"password\":\"[REDACTED]\",\"ok\":1}`,
        ["hunter2", "other"],
      ],
      [
        String.raw`{\"password\":{\"a\":[\"hunter2\",{\"b\":\"other\"}],\"ok\":1},\"ok\":true}`,
        String.raw`{\"password\":\"[REDACTED]\",\"ok\":true}`,
        ["hunter2", "other"],
      ],
      [
        String.raw`{\"password\":123,\"token\":false,\"secret\":null,\"ok\":\"keep\"}`,
        String.raw`{\"password\":\"[REDACTED]\",\"token\":\"[REDACTED]\",\"secret\":\"[REDACTED]\",\"ok\":\"keep\"}`,
        ["123", "false", "null"],
      ],
      [
        String.raw`{\"aws_secret_access_key\":\"aws-secret\",\"client_secret\":\"client-secret\"}`,
        String.raw`{\"aws_secret_access_key\":\"[REDACTED]\",\"client_secret\":\"[REDACTED]\"}`,
        ["aws-secret", "client-secret"],
      ],
      [
        String.raw`{\"password\":\"a\\\"b\",\"ok\":1}`,
        String.raw`{\"password\":\"[REDACTED]\",\"ok\":1}`,
        ['a\\"b'],
      ],
      [
        String.raw`{\'password\':\'hunter2\'}`,
        String.raw`{\'password\':\'[REDACTED]\'}`,
        ["hunter2"],
      ],
    ];
    for (const [input, expected, secrets] of cases) {
      const redacted = redactText(input);
      for (const secret of secrets) expect(redacted, `${input} -> ${secret}`).not.toContain(secret);
      expect(redacted, input).toBe(expected);
    }

    // Escaped fragment inside a valid outer JSON string.
    const escapedOuter = String.raw`{"x":"\\\"password\\\":\\\"hunter2\\\""}`;
    const escapedOuterRedacted = redactText(escapedOuter);
    expect(escapedOuterRedacted).toBe(String.raw`{"x":"\\\"password\\\":\\\"[REDACTED]\\\""}`);
    expect(() => JSON.parse(escapedOuterRedacted)).not.toThrow();
    expect(JSON.parse(escapedOuterRedacted)).toHaveProperty("x");
    expect(JSON.parse(escapedOuterRedacted).x).not.toContain("hunter2");

    const escapedNote = String.raw`{"note":"I said \\\"password\\\":\\\"hunter2\\\""}`;
    const escapedNoteRedacted = redactText(escapedNote);
    expect(escapedNoteRedacted).toBe(
      String.raw`{"note":"I said \\\"password\\\":\\\"[REDACTED]\\\""}`,
    );
    expect(() => JSON.parse(escapedNoteRedacted)).not.toThrow();

    // Non-canonical double-escaped raw JSON still gets redacted.
    const doubleEscaped = String.raw`{\\"password\\":\\"hunter2\\"}`;
    const doubleEscapedRedacted = redactText(doubleEscaped);
    expect(doubleEscapedRedacted).not.toContain("hunter2");
    expect(doubleEscapedRedacted).toContain("[REDACTED]");

    // Adversarial mixed normal and escaped fragments in one message.
    const mixed = `password=abc ${String.raw`{\"password\":\"hunter2\"}`} tail "keep"`;
    expect(redactText(mixed)).not.toContain("hunter2");
  });

  it("scrubs Stripe test/project keys and webhook secrets", () => {
    for (const secret of [
      "sk_test_1234567890abcdefghij",
      "rk_test_1234567890abcdefghij",
      "sk-proj-1234567890abcdefghij",
      "whsec_1234567890abcdefghij",
    ]) {
      const redacted = redactText(`value ${secret} end`);
      expect(redacted, secret).not.toContain(secret);
      expect(redacted, secret).toContain(REDACTED);
    }
  });
});

describe("credential attribute key detection", () => {
  it("drops prefixed/cased credential keys and keeps benign lookalikes", () => {
    for (const key of [
      "aws_secret_access_key",
      "awsSecretAccessKey",
      "my_client_secret",
      "MyClientSecret",
      "secret_access_key",
      "aws_signing_key",
      "encryption_key",
      "apiKey",
      "x-snag-ingest-key",
      "session_id",
      "connect.sid",
      "jwt_token",
    ]) {
      expect(isSensitiveAttrKey(key), key).toBe(true);
    }
    for (const key of ["session_title", "monkey", "hockey", "order_id", "url"]) {
      expect(isSensitiveAttrKey(key), key).toBe(false);
    }
    const attrs = redactAttrs({
      aws_secret_access_key: "aws-secret",
      my_client_secret: "client-secret",
      secret_access_key: "secret-key",
      aws_signing_key: "signing-key",
      nested: {
        items: [
          { ClientSecret: "nested-client-secret", apiKey: "nested-api-key", ok: 1 },
          { Authorization: "Bearer nested-bearer", cookie: "a=b; session=SECRET" },
        ],
      },
    });
    expect(attrs).toEqual({ nested: { items: [{ ok: 1 }, {}] } });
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
      aws_secret_access_key: "aws",
      my_client_secret: "client",
      aws_signing_key: "signing",
      session_id: "sid",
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

describe("log redaction safety and performance", () => {
  it("does not prototype-pollute attribute objects", () => {
    const input = JSON.parse(
      '{"__proto__":{"polluted":"bad"},"constructor":"bad","prototype":"bad","ok":"yes","nested":{"__proto__":{"x":1},"keep":true}}',
    ) as Record<string, unknown>;
    const attrs = redactAttrs(input);
    expect(attrs).toEqual({ ok: "yes", nested: { keep: true } });
    expect((attrs as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(Object.getPrototypeOf(attrs)).toBe(Object.prototype);
    expect((attrs as Record<string, unknown>)["constructor"]).toBe(Object);
    expect(JSON.stringify(attrs)).toBe('{"ok":"yes","nested":{"keep":true}}');
  });

  it("redacts long benign lines and emails quickly without ReDoS", () => {
    // Warm up regex JIT before timing.
    redactText("warmup@example.com");
    const samples = [
      "9".repeat(32 * 1024),
      "a".repeat(32 * 1024),
      "a.".repeat(16 * 1024),
      `${"a".repeat(32 * 1024)}@${"b".repeat(32 * 1024)}`,
      `${"x".repeat(32 * 1024)}://${"y".repeat(32 * 1024)}`,
    ];
    for (const sample of samples) {
      const started = performance.now();
      const redacted = redactText(sample);
      const elapsed = performance.now() - started;
      expect(redacted.length).toBeGreaterThan(0);
      expect(elapsed, `redaction took ${elapsed.toFixed(1)}ms`).toBeLessThan(150);
    }
    expect(redactText("contact jane.doe@example.com")).toBe("contact [REDACTED_EMAIL]");
    const longEmail = `${"a".repeat(1000)}@example.com`;
    expect(redactText(longEmail)).toBe(REDACTED_EMAIL);
    expect(redactText("user:pass@host without scheme")).toBe("user:pass@host without scheme");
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
