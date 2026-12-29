import { z } from "zod";
import { ISSUE_TYPES, SEVERITIES } from "./domain";

/** Server-side validation matching the CHECK constraints of the Postgres issues table. */
export const issueFieldsSchema = z.object({
  title: z.string().trim().min(1).max(2000),
  description: z.string().max(20_000),
  steps: z.string().max(20_000),
  expected: z.string().max(20_000),
  actual: z.string().max(20_000),
  notes: z.string().max(20_000),
  type: z.enum(ISSUE_TYPES),
  severity: z.enum(SEVERITIES),
});

/** Region on the picture as fractions of its width and height, inside the frame. */
export const issueRegionSchema = z
  .object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().min(0.005).max(1),
    h: z.number().min(0.005).max(1),
  })
  .refine((region) => region.x + region.w <= 1 + 1e-9 && region.y + region.h <= 1 + 1e-9, {
    message: "Region exceeds the picture",
  })
  .nullable()
  .optional();

export type IssueFields = z.infer<typeof issueFieldsSchema>;
