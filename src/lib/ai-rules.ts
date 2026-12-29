import { z } from "zod";
import { ISSUE_TYPES, SEVERITIES, parseRegion } from "./domain";

const ISSUE_CONFIDENCE = 0.75;
const QUESTION_CONFIDENCE = 0.4;

/** Sure enough becomes an issue, doubtful becomes a question, the rest is dropped. */
export function routeFinding(confidence: number): "issue" | "question" | "drop" {
  if (confidence >= ISSUE_CONFIDENCE) return "issue";
  if (confidence >= QUESTION_CONFIDENCE) return "question";
  return "drop";
}

const text = z.string().trim().catch("");

export const findingSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: text,
  steps: text,
  expected: text,
  actual: text,
  type: z.enum(ISSUE_TYPES).catch("other"),
  severity: z.enum(SEVERITIES).catch("medium"),
  confidence: z.coerce.number().min(0).max(1).catch(0),
  region: z.unknown().optional().transform(parseRegion),
  question: text,
  same_as: z.string().nullish().catch(null),
});
export type Finding = z.infer<typeof findingSchema>;

export const analysisSchema = z.object({
  findings: z.array(z.unknown()).catch([]),
  answers: z.array(z.unknown()).catch([]),
});

export const answerSchema = z.object({
  id: z.string(),
  verdict: z.enum(["yes", "no"]),
  note: text,
});

export const sameSchema = z.object({ same_as: z.string().nullable().catch(null) });

/** Structural check of a Linear field suggestion; ids are validated against metadata later. */
export const linearSuggestionSchema = z.object({
  projectId: z.string().nullish().catch(null),
  labelIds: z.array(z.string()).catch([]),
  priority: z.number().nullish().catch(null),
});

export const summarySchema = z.object({
  summary: z.string().trim().min(1),
  merge: z.array(z.object({ keep: z.string(), drop: z.array(z.string()) })).catch([]),
});

/** Keeps every valid entry, so one malformed item does not lose the others. */
export function parseEach<T extends z.ZodType>(schema: T, items: unknown[]): z.infer<T>[] {
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

function words(title: string): Set<string> {
  return new Set(title.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
}

export function isNearDuplicate(title: string, known: string[]): boolean {
  const candidate = words(title);
  if (candidate.size === 0) return false;
  return known.some((other) => {
    const existing = words(other);
    const shared = [...candidate].filter((word) => existing.has(word)).length;
    return shared / (candidate.size + existing.size - shared) >= 0.7;
  });
}

export type Trigger = "picture" | "speech";

/** An issue or question that already exists, under the short name the AI knows it by. */
export interface KnownEntry {
  ref: string;
  id: string;
  kind: "issue" | "question";
  title: string;
  /** Dismissed issues and questions answered with no. */
  closed: boolean;
  /** How it was noticed so far. */
  sources: string[];
}

export type Plan =
  { action: "issue" | "question" | "drop" } | { action: "attach" | "confirm"; entry: KnownEntry };

/** One problem stays one issue: what is said and what is seen about it are combined. */
export function planFinding(
  finding: Pick<Finding, "title" | "confidence" | "same_as">,
  trigger: Trigger,
  known: KnownEntry[],
): Plan {
  const route = routeFinding(finding.confidence);
  if (route === "drop") return { action: "drop" };
  const entry =
    known.find((item) => item.ref === finding.same_as) ??
    known.find((item) => isNearDuplicate(finding.title, [item.title]));
  if (!entry) return { action: route };
  if (entry.closed) return { action: "drop" };
  // The picture keeps showing the same defect, so it counts once; every spoken remark is kept.
  if (trigger === "picture" && entry.sources.includes("picture")) return { action: "drop" };
  if (entry.kind === "issue") return { action: "attach", entry };
  return route === "issue" ? { action: "confirm", entry } : { action: "drop" };
}

const USD_PER_MILLION = {
  "deepseek-flash": { cached: 0.003, input: 0.15, output: 0.6 },
  "deepseek-v4-pro": { cached: 0.022, input: 0.66, output: 1.98 },
} as const;
export type DeepSeekModel = keyof typeof USD_PER_MILLION;

/** Weekdays 01:00-04:00 and 06:00-10:00 UTC cost double; Chinese holidays are not known here. */
export function isPeak(at: Date): boolean {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  if (day === 0 || day === 6) return false;
  return (hour >= 1 && hour < 4) || (hour >= 6 && hour < 10);
}

export function modelCost(
  model: DeepSeekModel,
  tokens: { cached: number; input: number; output: number },
  at: Date,
): number {
  const price = USD_PER_MILLION[model];
  const offPeak =
    (tokens.cached * price.cached + tokens.input * price.input + tokens.output * price.output) /
    1_000_000;
  return isPeak(at) ? offPeak * 2 : offPeak;
}

/** List price; DeepSeek currently discounts it by half. */
export const SPEECH_TO_TEXT_USD_PER_HOUR = 0.116;
export const TEXT_TO_SPEECH_USD_PER_CHARACTER = 0.45 / 10_000;
