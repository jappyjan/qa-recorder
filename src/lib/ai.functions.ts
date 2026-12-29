import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { SPEECH_TO_TEXT_USD_PER_HOUR, TEXT_TO_SPEECH_USD_PER_CHARACTER } from "./ai-rules";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";

export type AiProblem = "key" | "balance" | "busy" | "failed";
export type AiResult<T> = ({ ok: true } & T) | { ok: false; problem: AiProblem };

function readForm(input: unknown): Record<string, FormDataEntryValue> {
  if (!(input instanceof FormData)) throw new Error("Expected form data");
  return Object.fromEntries(input.entries());
}

const image = z.instanceof(Blob).refine((blob) => blob.size < 8_000_000);

async function guarded<T extends object>(work: () => Promise<T>): Promise<AiResult<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    const { DeepSeekError } = await import("./deepseek.server");
    if (error instanceof DeepSeekError) return { ok: false, problem: error.problem };
    console.error("AI step failed", error);
    return { ok: false, problem: "failed" };
  }
}

export const getAiStatus = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async () =>
    guarded(async () => {
      const { balance } = await import("./deepseek.server");
      return balance();
    }),
  );

export const transcribeSpeech = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: FormData) =>
    z
      .object({
        sessionId: z.uuid(),
        startMs: z.coerce.number().int().min(0),
        endMs: z.coerce.number().int().min(0),
        audio: z.instanceof(Blob).refine((blob) => blob.size <= 8 * 1024 * 1024),
      })
      .parse(readForm(input)),
  )
  .handler(async ({ data, context }) =>
    guarded(async () => {
      const { transcribe } = await import("./deepseek.server");
      const { addUsage } = await import("./ai.server");
      const { text, durationMs } = await transcribe(data.audio);
      await addUsage(context.supabase, data.sessionId, {
        speechMs: durationMs,
        cost: (durationMs / 3_600_000) * SPEECH_TO_TEXT_USD_PER_HOUR,
      });
      if (text) {
        const { error } = await context.supabase.from("transcript_segments").insert({
          session_id: data.sessionId,
          start_ms: data.startMs,
          end_ms: data.endMs,
          text,
        });
        if (error) throw error;
      }
      return { text };
    }),
  );

export const checkMoment = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: FormData) =>
    z
      .object({
        sessionId: z.uuid(),
        trigger: z.enum(["picture", "speech"]),
        atMs: z.coerce.number().int().min(0),
        full: image.optional(),
        crop: image.optional(),
        cropRegion: z.string().max(100).optional(),
      })
      .parse(readForm(input)),
  )
  .handler(async ({ data, context }) =>
    guarded(async () => {
      const { analyseMoment } = await import("./ai.server");
      await analyseMoment(context.supabase, {
        sessionId: data.sessionId,
        trigger: data.trigger,
        atMs: data.atMs,
        full: data.full ?? null,
        crop: data.crop ?? null,
        cropRegion: data.cropRegion ?? null,
      });
      return {};
    }),
  );

export const answerQuestion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z.object({ questionId: z.uuid(), verdict: z.enum(["yes", "no", "skipped"]) }).parse(input),
  )
  .handler(async ({ data, context }) => {
    const { settleQuestion } = await import("./ai.server");
    await settleQuestion(context.supabase, data.questionId, data.verdict);
  });

export const speakQuestion = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ questionId: z.uuid() }).parse(input))
  .handler(async ({ data, context }) =>
    guarded(async () => {
      const { speak } = await import("./deepseek.server");
      const { addUsage } = await import("./ai.server");
      const { data: question, error } = await context.supabase
        .from("questions")
        .select("question, session_id")
        .eq("id", data.questionId)
        .single();
      if (error) throw error;
      const audio = await speak(question.question.slice(0, 500));
      await addUsage(context.supabase, question.session_id, {
        cost: question.question.length * TEXT_TO_SPEECH_USD_PER_CHARACTER,
      });
      return { audio: Buffer.from(audio).toString("base64") };
    }),
  );

export const summarise = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ sessionId: z.uuid() }).parse(input))
  .handler(async ({ data, context }) =>
    guarded(async () => {
      const { summariseSession } = await import("./ai.server");
      await summariseSession(context.supabase, data.sessionId);
      return {};
    }),
  );
