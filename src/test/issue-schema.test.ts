import { describe, expect, it } from "vitest";
import { issueFieldsSchema, issueRegionSchema } from "@/lib/issue-schema";

const valid = {
  title: "Button does nothing",
  description: "",
  steps: "",
  expected: "",
  actual: "",
  notes: "",
  type: "visual",
  severity: "high",
};

describe("issue input validation", () => {
  it("accepts the enums from the database CHECK constraints", () => {
    expect(issueFieldsSchema.parse(valid)).toMatchObject({ type: "visual", severity: "high" });
    expect(issueFieldsSchema.safeParse({ ...valid, type: "functional" }).success).toBe(true);
    expect(issueFieldsSchema.safeParse({ ...valid, severity: "critical" }).success).toBe(true);
  });

  it("rejects unknown type/severity values and empty titles", () => {
    expect(issueFieldsSchema.safeParse({ ...valid, type: "made-up" }).success).toBe(false);
    expect(issueFieldsSchema.safeParse({ ...valid, severity: "urgent" }).success).toBe(false);
    expect(issueFieldsSchema.safeParse({ ...valid, title: "   " }).success).toBe(false);
  });

  it("bounds the screenshot region to the picture", () => {
    expect(issueRegionSchema.safeParse(null).success).toBe(true);
    expect(issueRegionSchema.safeParse(undefined).success).toBe(true);
    expect(issueRegionSchema.safeParse({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }).success).toBe(true);
    for (const bad of [
      { x: -0.1, y: 0, w: 0.2, h: 0.2 },
      { x: 0.9, y: 0, w: 0.2, h: 0.2 },
      { x: 0, y: 0, w: 1.2, h: 0.2 },
      { x: 0, y: 0, w: 0, h: 0.2 },
      { x: "0", y: 0, w: 0.2, h: 0.2 },
      { x: 0, y: 0, w: 0.2 },
      "nope",
    ]) {
      expect(issueRegionSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
