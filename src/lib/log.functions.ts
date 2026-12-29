import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireUser } from "./auth-middleware";
import { isValidSessionClock, parseIsoTimestamp } from "./log-clock";

const sessionId = z.uuid();
const tokenId = z.uuid();
const label = z.string().trim().max(120);
const isoTimestamp = z
  .string()
  .max(40)
  .refine((value) => parseIsoTimestamp(value) !== null, { message: "Invalid timestamp" });

const sessionClockSchema = z
  .object({
    startedAt: isoTimestamp,
    stoppedAt: isoTimestamp.nullable(),
    pauses: z
      .array(
        z.object({
          pausedAt: isoTimestamp,
          resumedAt: isoTimestamp.nullable(),
        }),
      )
      .max(2000),
  })
  .refine(isValidSessionClock, { message: "Invalid session clock" });

const createInput = z.object({ sessionId, label: label.optional() });

async function createTokenForUser(userId: string, sessionIdValue: string, labelValue: string) {
  const { assertSessionOwned } = await import("./data.server");
  const { createIngestTokenRecord } = await import("./logs.server");
  await assertSessionOwned(userId, sessionIdValue);
  return createIngestTokenRecord(userId, sessionIdValue, labelValue);
}

export const createIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => createInput.parse(input))
  .handler(async ({ data, context }) => {
    return createTokenForUser(context.user.id, data.sessionId, data.label ?? "");
  });

export const listIngestTokens = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { listIngestTokensRecord } = await import("./logs.server");
    return { tokens: await listIngestTokensRecord(context.user.id, data.sessionId) };
  });

export const revokeIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, tokenId }).parse(input))
  .handler(async ({ data, context }) => {
    const { revokeIngestTokenRecord } = await import("./logs.server");
    await revokeIngestTokenRecord(context.user.id, data.sessionId, data.tokenId);
  });

/** Revokes an existing token and returns a fresh one for the same session (plaintext shown once). */
export const rotateIngestToken = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, tokenId, label: label.optional() }).parse(input))
  .handler(async ({ data, context }) => {
    const { revokeIngestTokenRecord } = await import("./logs.server");
    await revokeIngestTokenRecord(context.user.id, data.sessionId, data.tokenId);
    return createTokenForUser(context.user.id, data.sessionId, data.label ?? "");
  });

export const saveSessionClock = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId, clock: sessionClockSchema }).parse(input))
  .handler(async ({ data, context }) => {
    const { saveSessionClockRecord } = await import("./logs.server");
    await saveSessionClockRecord(context.user.id, data.sessionId, data.clock);
  });

export const getSessionClock = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { getSessionClockRecord } = await import("./logs.server");
    return { clock: await getSessionClockRecord(context.user.id, data.sessionId) };
  });

export const listLogChunks = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ sessionId }).parse(input))
  .handler(async ({ data, context }) => {
    const { listLogChunksRecord } = await import("./logs.server");
    return { chunks: await listLogChunksRecord(context.user.id, data.sessionId) };
  });
