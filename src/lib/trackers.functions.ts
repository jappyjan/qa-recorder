import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { decideResend } from "./export-rules";
import { trackerBody } from "./report/issue-text";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { TARGETS, type Destination, type TrackerProblem } from "./trackers";

const target = z.enum(TARGETS);

export type SendResult =
  | { ok: true; ref: string; url: string; alreadySent: boolean }
  | { ok: false; reason: "in-progress" | TrackerProblem };

export type Destinations =
  { status: "ok"; destinations: Destination[] } | { status: "not-connected" | TrackerProblem };

/** Checks a key with its service and keeps it, encrypted, for the signed-in account. */
export const connectTracker = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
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
      let account: string;
      try {
        account = await whoOwns(data);
      } catch (failure) {
        return { ok: false, problem: failure instanceof TrackerError ? failure.problem : "failed" };
      }
      const { error } = await context.supabase.from("tracker_connections").upsert({
        user_id: context.userId,
        target: data.target,
        account,
        encrypted_key: await seal(data.key, keyPurpose(context.userId, data.target)),
      });
      if (error) throw error;
      return { ok: true };
    },
  );

export const getDestinations = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ target }).parse(input))
  .handler(async ({ data, context }): Promise<Destinations> => {
    const { listDestinations, loadAccess, TrackerError } = await import("./trackers.server");
    try {
      const access = await loadAccess(context.supabase, context.userId, data.target);
      if (!access) return { status: "not-connected" };
      return { status: "ok", destinations: await listDestinations(access) };
    } catch (failure) {
      if (!(failure instanceof TrackerError)) console.error(failure);
      return { status: failure instanceof TrackerError ? failure.problem : "failed" };
    }
  });

export const sendIssue = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) =>
    z
      .object({
        issueId: z.uuid(),
        target,
        destination: z.string().regex(/^[\w.-]+(\/[\w.-]+)?$/),
        destinationLabel: z.string().max(200),
        origin: z.url(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<SendResult> => {
    const { createInTracker, findInTracker, loadAccess, TrackerError } =
      await import("./trackers.server");
    const db = context.supabase;
    let access;
    try {
      access = await loadAccess(db, context.userId, data.target);
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, reason: failure.problem };
      throw failure;
    }
    if (!access) return { ok: false, reason: "key" };
    const { data: issue, error } = await db
      .from("issues")
      .select("*, sessions!inner(title), sightings:issue_sightings(*)")
      .eq("id", data.issueId)
      .single();
    if (error) throw error;

    const attempt = {
      destination: data.destination,
      destination_label: data.destinationLabel,
      status: "sending",
      error: null,
      attempted_at: new Date().toISOString(),
    };
    // One row per issue and tracker: whoever creates or claims it is the only one sending.
    let earlier: { destination: string; created_at: string } | null = null;
    let claim = await db
      .from("issue_exports")
      .insert({ ...attempt, issue_id: issue.id, target: data.target })
      .select()
      .maybeSingle();
    if (claim.error) {
      if (claim.error.code !== "23505") throw claim.error;
      const { data: existing, error: readError } = await db
        .from("issue_exports")
        .select()
        .eq("issue_id", issue.id)
        .eq("target", data.target)
        .single();
      if (readError) throw readError;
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
      claim = await db
        .from("issue_exports")
        .update({ status: "sending", error: null, attempted_at: attempt.attempted_at })
        .eq("id", existing.id)
        .eq("attempted_at", existing.attempted_at)
        .select()
        .maybeSingle();
      if (claim.error) throw claim.error;
    }
    const row = claim.data;
    if (!row) return { ok: false, reason: "in-progress" };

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
          trackerBody(issue, issue.sessions.title, data.origin),
        ));
      const { error: saveError } = await db
        .from("issue_exports")
        .update({
          status: "sent",
          external_ref: sent.ref,
          url: sent.url,
          ...(found
            ? {}
            : { destination: data.destination, destination_label: data.destinationLabel }),
        })
        .eq("id", row.id);
      if (saveError) console.error("Could not record the sent issue", saveError.message);
      return { ok: true, ...sent, alreadySent: found !== null };
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : "unknown";
      await db.from("issue_exports").update({ status: "failed", error: message }).eq("id", row.id);
      return { ok: false, reason: failure instanceof TrackerError ? failure.problem : "failed" };
    }
  });
