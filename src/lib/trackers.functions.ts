import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { decideResend, validTrackerDestination } from "./export-rules";
import { trackerBody } from "./report/issue-text";
import { requireUser } from "./auth-middleware";
import type { Destination, TrackerProblem } from "./trackers";

const TARGETS = ["github", "linear"] as const;

const target = z.enum(TARGETS);

export type SendResult =
  | { ok: true; ref: string; url: string; alreadySent: boolean }
  | { ok: false; reason: "in-progress" | TrackerProblem };

export type Destinations =
  { status: "ok"; destinations: Destination[] } | { status: "not-connected" | TrackerProblem };

/** Checks a key with its service and keeps it, encrypted, for the signed-in account. */
export const connectTracker = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        target,
        key: z
          .string()
          .trim()
          .regex(/^[\x21-\x7e]{1,500}$/),
      })
      .parse(input),
  )
  .handler(
    async ({ data, context }): Promise<{ ok: true } | { ok: false; problem: TrackerProblem }> => {
      const { keyPurpose, TrackerError, whoOwns } = await import("./trackers.server");
      const { seal } = await import("./secret-box.server");
      const { upsertTrackerConnection } = await import("./data.server");
      let account: string;
      try {
        account = await whoOwns(data);
      } catch (failure) {
        return { ok: false, problem: failure instanceof TrackerError ? failure.problem : "failed" };
      }
      await upsertTrackerConnection(
        context.user.id,
        data.target,
        account,
        await seal(data.key, keyPurpose(context.user.id, data.target)),
      );
      return { ok: true };
    },
  );

export const getDestinations = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ target }).parse(input))
  .handler(async ({ data, context }): Promise<Destinations> => {
    const { listDestinations, loadAccess, TrackerError } = await import("./trackers.server");
    try {
      const access = await loadAccess(context.user.id, data.target);
      if (!access) return { status: "not-connected" };
      return { status: "ok", destinations: await listDestinations(access) };
    } catch (failure) {
      if (!(failure instanceof TrackerError)) console.error(failure);
      return { status: failure instanceof TrackerError ? failure.problem : "failed" };
    }
  });

export const sendIssue = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        issueId: z.uuid(),
        target,
        destination: z.string().max(200).refine(validTrackerDestination, "Invalid destination"),
        destinationLabel: z.string().max(200),
        origin: z.url(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<SendResult> => {
    const { createInTracker, findInTracker, loadAccess, TrackerError } =
      await import("./trackers.server");
    const {
      claimIssueExport,
      getIssueExport,
      getIssueForSend,
      markIssueExportFailed,
      markIssueExportSent,
      retryIssueExport,
    } = await import("./data.server");
    const userId = context.user.id;
    let access;
    try {
      access = await loadAccess(userId, data.target);
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, reason: failure.problem };
      throw failure;
    }
    if (!access) return { ok: false, reason: "key" };
    const loaded = await getIssueForSend(userId, data.issueId);
    if (!loaded) throw new Error("Issue not found");
    const { issue, sessionTitle } = loaded;

    // One row per issue and tracker: whoever creates or claims it is the only one sending.
    let earlier: { destination: string; created_at: string } | null = null;
    const claim = await claimIssueExport(
      userId,
      issue.id,
      data.target,
      data.destination,
      data.destinationLabel,
    );
    let row = claim.row;
    if (!row) {
      const existing = claim.existing;
      if (!existing) throw new Error("Issue not found");
      const decision = decideResend(existing, Date.now());
      if (decision === "already-sent") {
        return {
          ok: true,
          ref: existing.external_ref ?? "",
          url: existing.url ?? "",
          alreadySent: true,
        };
      }
      if (decision === "in-progress") return { ok: false, reason: "in-progress" };
      earlier = existing;
      row = await retryIssueExport(userId, existing);
      if (!row) return { ok: false, reason: "in-progress" };
    }

    try {
      const found = earlier
        ? await findInTracker(access, earlier.destination, row.id, earlier.created_at)
        : null;
      const sent =
        found ??
        (await createInTracker(
          access,
          data.destination,
          row.id,
          issue,
          trackerBody(issue, sessionTitle, data.origin),
        ));
      await markIssueExportSent(
        userId,
        row.id,
        sent,
        found ? undefined : { id: data.destination, label: data.destinationLabel },
      );
      return { ok: true, ...sent, alreadySent: found !== null };
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "unknown";
      await markIssueExportFailed(userId, row.id, message);
      return { ok: false, reason: failure instanceof TrackerError ? failure.problem : "failed" };
    }
  });

export const getTrackers = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .handler(async ({ context }) => {
    const { getTrackerConnections } = await import("./data.server");
    return getTrackerConnections(context.user.id);
  });

export const setTrackerDefault = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        target,
        destinationId: z.string().min(1).max(300),
        destinationLabel: z.string().max(300),
      })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const { setTrackerDefault: update } = await import("./data.server");
    await update(context.user.id, data.target, data.destinationId, data.destinationLabel);
  });

export const disconnectTracker = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ target }).parse(input))
  .handler(async ({ data, context }) => {
    const { removeTrackerConnection } = await import("./data.server");
    await removeTrackerConnection(context.user.id, data.target);
  });
