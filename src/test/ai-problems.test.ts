// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyAiError, isDeterministicDbError } from "@/lib/ai-problems";
import { isSerializedZodArray, isValidationErrorMessage } from "@/lib/validation-errors";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AI failure classification", () => {
  it("treats validation, 4xx, not-found and deterministic DB failures as permanent", () => {
    expect(classifyAiError(Object.assign(new Error("Too big"), { statusCode: 404 }))).toEqual({
      problem: "permanent",
      detail: "This recording or question is no longer available.",
      transport: false,
    });
    expect(
      classifyAiError(new Error("Too big: expected string to have <=500 characters")),
    ).toMatchObject({ problem: "permanent", detail: "The file for this check is too large." });
    expect(classifyAiError(new Error("Invalid UUID"))).toMatchObject({ problem: "permanent" });
    expect(
      classifyAiError(Object.assign(new Error("bad"), { name: "ZodError", issues: [] })),
    ).toMatchObject({ problem: "permanent" });
    expect(classifyAiError(Object.assign(new Error("Missing"), { statusCode: 404 }))).toEqual({
      problem: "permanent",
      detail: "This recording or question is no longer available.",
      transport: false,
    });
    expect(classifyAiError(Object.assign(new Error("bad data"), { statusCode: 422 }))).toEqual({
      problem: "permanent",
      detail: "bad data",
      transport: false,
    });
    expect(
      classifyAiError(
        Object.assign(new Error("The check could not be saved"), { permanent: true }),
      ),
    ).toMatchObject({ problem: "permanent" });
    expect(classifyAiError(new Error("Issue not found"))).toMatchObject({ problem: "permanent" });
    expect(isDeterministicDbError({ code: "23505" })).toBe(true);
    expect(isDeterministicDbError({ code: "22P02" })).toBe(true);
    expect(isDeterministicDbError({ code: "08006" })).toBe(false);
    expect(isDeterministicDbError({ code: "40001" })).toBe(false);
  });

  it("never leaks server not-found details for another account's item", () => {
    const result = classifyAiError(
      Object.assign(new Error("Session belongs to user-secret-123"), { statusCode: 404 }),
    );
    expect(result.problem).toBe("permanent");
    expect(result.detail).not.toContain("user-secret-123");
  });

  it("maps auth, retryable DeepSeek and transport failures appropriately", () => {
    expect(classifyAiError(Object.assign(new Error("no"), { statusCode: 401 }))).toEqual({
      problem: "auth",
      detail: "Sign in again to sync.",
      transport: false,
    });
    expect(classifyAiError(new Error("Unauthorized"))).toMatchObject({ problem: "auth" });
    expect(classifyAiError({ status: 403 })).toMatchObject({ problem: "auth" });
    expect(classifyAiError(new Error("Sign in again to sync."))).toMatchObject({
      problem: "auth",
    });
    expect(classifyAiError({ statusCode: 500 })).toEqual({
      problem: "failed",
      transport: false,
      outage: true,
    });
    expect(classifyAiError({ statusCode: 429 })).toEqual({
      problem: "failed",
      transport: false,
      outage: true,
    });
    expect(classifyAiError({ statusCode: 408 })).toEqual({
      problem: "failed",
      transport: false,
      outage: true,
    });
    expect(classifyAiError(new TypeError("Failed to fetch"))).toEqual({
      problem: "failed",
      transport: true,
      outage: true,
    });
    expect(classifyAiError({ name: "DeepSeekError", problem: "balance" })).toEqual({
      problem: "balance",
      transport: false,
    });
    expect(classifyAiError({ name: "DeepSeekError", problem: "busy" })).toEqual({
      problem: "busy",
      transport: false,
      outage: true,
    });
    // Transient DB SQLSTATE classes are outages that stop the queue instead of failures.
    for (const code of ["08006", "40001", "53300", "57P01"]) {
      expect(classifyAiError({ code, message: "database unavailable" }), code).toMatchObject({
        problem: "failed",
        outage: true,
      });
    }
    expect(classifyAiError({ code: "23505", message: "duplicate" })).not.toMatchObject({
      outage: true,
    });
  });

  it("recognises serialized Zod messages and issue arrays", () => {
    expect(isValidationErrorMessage("Invalid UUID")).toBe(true);
    expect(isValidationErrorMessage("invalid_format")).toBe(true);
    expect(isValidationErrorMessage("Too small: expected string to have >=1 characters")).toBe(
      true,
    );
    expect(isValidationErrorMessage("Session not found")).toBe(false);
    const serialized = JSON.stringify([
      { code: "invalid_format", format: "uuid", path: ["sessionId"], message: "Invalid UUID" },
    ]);
    expect(isSerializedZodArray(serialized)).toBe(true);
    expect(isValidationErrorMessage(serialized)).toBe(true);
    expect(isSerializedZodArray("[1,2,3]")).toBe(false);
    expect(isSerializedZodArray("not json [")).toBe(false);
  });
});
