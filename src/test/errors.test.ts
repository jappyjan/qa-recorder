// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { toPublicServerFnError } from "@/lib/server-fn-errors";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("server function error boundary", () => {
  it("logs and masks raw DB/config errors so internals are never serialized", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const raw = Object.assign(
      new Error(
        "connect ECONNREFUSED 10.20.30.40:5432 while running migration 0001_initial_schema for DATABASE_URL",
      ),
      { code: "ECONNREFUSED", cause: new Error("password authentication failed for user snag") },
    );
    const safe = toPublicServerFnError(raw) as Error;
    expect(safe).toBeInstanceOf(Error);
    expect(safe).not.toBe(raw);
    expect(safe.message).toBe("Something went wrong. Please try again.");
    expect((safe as Error & { statusCode?: number }).statusCode).toBe(500);
    expect(String(safe)).not.toContain("ECONNREFUSED");
    expect(String(safe)).not.toContain("5432");
    expect(String(safe)).not.toContain("DATABASE_URL");
    expect(JSON.stringify(safe)).not.toContain("10.20.30.40");
    expect((safe as { cause?: unknown }).cause).toBeUndefined();
    expect(logged).toHaveBeenCalledWith("[server-fn] unexpected error", raw);

    const config = toPublicServerFnError(new Error("SESSION_SECRET is not set")) as Error;
    expect(config.message).toBe("Something went wrong. Please try again.");
    expect(JSON.stringify(config)).not.toContain("SESSION_SECRET");
  });

  it("preserves deliberate user-facing errors", () => {
    const unauthorized = Object.assign(new Error("Unauthorized"), { statusCode: 401 });
    expect(toPublicServerFnError(unauthorized)).toBe(unauthorized);

    const notFound = Object.assign(new Error("Session not found"), { statusCode: 404 });
    expect(toPublicServerFnError(notFound)).toBe(notFound);

    const zodLike = Object.assign(new Error("Invalid input"), {
      name: "ZodError",
      issues: [{ path: ["title"], message: "Required" }],
    });
    expect(toPublicServerFnError(zodLike)).toBe(zodLike);

    const deepseek = Object.assign(new Error("DeepSeek returned 402"), {
      name: "DeepSeekError",
      problem: "balance",
    });
    expect(toPublicServerFnError(deepseek)).toBe(deepseek);

    const tracker = Object.assign(new Error("github returned 401"), {
      name: "TrackerError",
      problem: "key",
    });
    expect(toPublicServerFnError(tracker)).toBe(tracker);

    const response = new Response("redirect", { status: 302 });
    expect(toPublicServerFnError(response)).toBe(response);
  });
});
