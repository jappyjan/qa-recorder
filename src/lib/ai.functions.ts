import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { classifyAiError, type AiFailure, type AiProblem } from "./ai-problems";
import { TEXT_TO_SPEECH_USD_PER_CHARACTER } from "./ai-rules";
import { requireUser } from "./auth-middleware";
import { HISTORY_FRAMES, type HistoryFrame } from "./recorder/frame-history";

export type { AiProblem } from "./ai-problems";
export type AiResult<T> = ({ ok: true } & T) | AiFailure;

function failureFromError(error: unknown): AiFailure {
  const classified = classifyAiError(error);
  const outage = classified.outage === true || classified.transport;
  return {
    ok: false,
    problem: classified.problem,
    ...(classified.detail ? { detail: classified.detail } : {}),
    ...(outage ? { outage: true } : {}),
  };
}

function readForm(input: unknown): Record<string, FormDataEntryValue> {
  if (!(input instanceof FormData)) throw new Error("Expected form data");
  return Object.fromEntries(input.entries());
}

const image = z.instanceof(Blob).refine((blob) => blob.size < 8_000_000);
const historyImage = z.instanceof(Blob).refine((blob) => blob.size > 0 && blob.size <= 2_000_000);
const historyMs = z.coerce.number().int().min(0).max(600_000);
const clientKey = z
  .uuid()
  .transform((value) => value.toLowerCase())
  .optional();

async function guarded<T extends object>(work: () => Promise<T>): Promise<AiResult<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    const { DeepSeekError } = await import("./deepseek.server");
    if (error instanceof DeepSeekError) {
      return {
        ok: false,
        problem: error.problem,
        ...(error.problem === "busy" ? { outage: true } : {}),
      };
    }
    console.error("AI step failed", error);
    return failureFromError(error);
  }
}

async function safely<T extends object>(work: () => Promise<AiResult<T>>): Promise<AiResult<T>> {
  try {
    return await work();
  } catch (error) {
    const { DeepSeekError } = await import("./deepseek.server");
    if (error instanceof DeepSeekError) {
      return {
        ok: false,
        problem: error.problem,
        ...(error.problem === "busy" ? { outage: true } : {}),
      };
    }
    console.error("AI step failed", error);
    return failureFromError(error);
  }
}

export const getAiStatus = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async () =>
    guarded(async () => {
      const { balance } = await import("./deepseek.server");
      return balance();
    }),
  );

export const transcribeSpeech = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input: FormData) =>
    z
      .object({
        sessionId: z.uuid(),
        startMs: z.coerce.number().int().min(0),
        endMs: z.coerce.number().int().min(0),
        audio: z.instanceof(Blob).refine((blob) => blob.size <= 8 * 1024 * 1024),
        clientKey,
      })
      .parse(readForm(input)),
  )
  .handler(async ({ data, context }) =>
    safely(async () => {
      const { transcribeSpeechForUser } = await import("./ai.server");
      return transcribeSpeechForUser(context.user.id, {
        sessionId: data.sessionId,
        startMs: data.startMs,
        endMs: data.endMs,
        audio: data.audio,
        ...(data.clientKey ? { clientKey: data.clientKey } : {}),
      });
    }),
  );

export const checkMoment = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input: FormData) => {
    const data = z
      .object({
        sessionId: z.uuid(),
        trigger: z.enum(["picture", "speech"]),
        atMs: z.coerce.number().int().min(0),
        full: image.optional(),
        crop: image.optional(),
        cropRegion: z.string().max(100).optional(),
        clientKey,
      })
      .parse(readForm(input));
    const blobs = input.getAll("history");
    const offsets = input.getAll("historyMs");
    if (blobs.length !== offsets.length) throw new Error("Each history frame needs a timestamp");
    const count = Math.min(blobs.length, HISTORY_FRAMES);
    const start = blobs.length - count;
    const history: HistoryFrame[] = Array.from({ length: count }, (_, index) => ({
      full: historyImage.parse(blobs[start + index]),
      beforeMs: historyMs.parse(offsets[start + index]),
    }));
    return { ...data, history };
  })
  .handler(async ({ data, context }) =>
    safely(async () => {
      const { checkMomentForUser } = await import("./ai.server");
      return checkMomentForUser(context.user.id, {
        sessionId: data.sessionId,
        trigger: data.trigger,
        atMs: data.atMs,
        full: data.full ?? null,
        crop: data.crop ?? null,
        cropRegion: data.cropRegion ?? null,
        history: data.history,
        ...(data.clientKey ? { clientKey: data.clientKey } : {}),
      });
    }),
  );

export const answerQuestion = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        questionId: z.uuid(),
        verdict: z.enum(["yes", "no", "skipped"]),
        clientKey,
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { answerQuestionForUser } = await import("./ai.server");
    return answerQuestionForUser(context.user.id, data.questionId, data.verdict, data.clientKey);
  });

export const voiceAnswerQuestion = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ questionId: z.uuid(), verdict: z.enum(["yes", "no", "skipped"]) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { answerVoiceQuestion } = await import("./ai.server");
    return answerVoiceQuestion(context.user.id, data.questionId, data.verdict);
  });

export const speakQuestion = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ questionId: z.uuid() }).parse(input))
  .handler(async ({ data, context }) =>
    guarded(async () => {
      const { speak } = await import("./deepseek.server");
      const { addUsage } = await import("./ai.server");
      const { getQuestionForUser } = await import("./data.server");
      const question = await getQuestionForUser(context.user.id, data.questionId);
      if (!question) throw new Error("Question not found");
      const audio = await speak(question.question.slice(0, 500));
      await addUsage(context.user.id, question.session_id, {
        cost: question.question.length * TEXT_TO_SPEECH_USD_PER_CHARACTER,
      });
      return { audio: Buffer.from(audio).toString("base64") };
    }),
  );

export const summarise = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId: z.uuid(), clientKey }).parse(input))
  .handler(async ({ data, context }) =>
    safely(async () => {
      const { summariseForUser } = await import("./ai.server");
      return summariseForUser(context.user.id, data.sessionId, data.clientKey);
    }),
  );
