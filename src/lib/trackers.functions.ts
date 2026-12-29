import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { decideResend, validTrackerDestination } from "./export-rules";
import { trackerBody } from "./report/issue-text";
import { requireUser } from "./auth-middleware";
import type { AiProblem } from "./deepseek.server";
import {
  LINEAR_PRIORITY_POLICIES,
  linearSuggestionBlocked,
  needsLinearMetadata,
  resolveLinearIssueFields,
  teamDefaultsFor,
  validateLinearSuggestion,
  type LinearIssueFields,
  type LinearTeamDefaults,
  type LinearTeamMetadata,
} from "./linear-fields";
import type { Destination, TrackerProblem } from "./trackers";

const TARGETS = ["github", "linear"] as const;

const target = z.enum(TARGETS);

export type SendResult =
  | { ok: true; ref: string; url: string; alreadySent: boolean; warnings: string[] }
  | { ok: false; reason: "in-progress" | TrackerProblem };

export type Destinations =
  { status: "ok"; destinations: Destination[] } | { status: "not-connected" | TrackerProblem };

export type LinearMetadataResult =
  { status: "ok"; metadata: LinearTeamMetadata } | { status: "not-connected" | TrackerProblem };

export type LinearSettingsResult =
  { ok: true } | { ok: false; message: string } | { ok: false; problem: TrackerProblem };

export interface LinearSuggestionValue {
  projectId: string | null;
  labelIds: string[];
  priority: number | null;
}

export type LinearSuggestionProblem = TrackerProblem | AiProblem | "disabled";

export type LinearSuggestionResult =
  { ok: true; suggestion: LinearSuggestionValue } | { ok: false; problem: LinearSuggestionProblem };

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
      const { clearCachedLinearMetadata, keyPurpose, TrackerError, whoOwns } =
        await import("./trackers.server");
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
      if (data.target === "linear") clearCachedLinearMetadata(context.user.id);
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

export const getLinearMetadata = createServerFn({ method: "GET" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ teamId: z.string().min(1).max(100) }).parse(input))
  .handler(async ({ data, context }): Promise<LinearMetadataResult> => {
    const { getCachedLinearTeamMetadata, loadAccess, TrackerError } =
      await import("./trackers.server");
    try {
      const access = await loadAccess(context.user.id, "linear");
      if (!access) return { status: "not-connected" };
      const metadata = await getCachedLinearTeamMetadata(context.user.id, access, data.teamId);
      return { status: "ok", metadata };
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
        fields: z
          .object({
            projectId: z.string().max(100).nullable().optional(),
            labelIds: z.array(z.string().max(100)).max(100).optional(),
            assigneeId: z.string().max(100).nullable().optional(),
            stateId: z.string().max(100).nullable().optional(),
            priority: z.number().int().min(0).max(4).nullable().optional(),
          })
          .optional(),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<SendResult> => {
    const { createInTracker, fetchLinearTeamMetadata, findInTracker, loadAccess, TrackerError } =
      await import("./trackers.server");
    const {
      claimIssueExport,
      getIssueExport,
      getIssueForSend,
      getLinearSettings,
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
          warnings: [],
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
      let warnings: string[] = [];
      let linearFields: LinearIssueFields | undefined;
      // A retry that finds the earlier issue keeps what was created then, fields included.
      if (!found && data.target === "linear") {
        const settings = await getLinearSettings(userId);
        const defaults = teamDefaultsFor(settings, data.destination);
        const override = data.fields;
        let metadata: LinearTeamMetadata | null = null;
        if (needsLinearMetadata(defaults, override)) {
          try {
            metadata = await fetchLinearTeamMetadata(access, data.destination);
          } catch (failure) {
            if (!(failure instanceof TrackerError) || failure.problem !== "failed") throw failure;
            warnings = [
              "Linear project, label, assignee and state couldn't be verified, so they were left out.",
            ];
          }
        }
        const resolved = resolveLinearIssueFields({
          metadata,
          defaults,
          override,
          severity: issue.severity,
        });
        linearFields = resolved.fields;
        warnings = [...warnings, ...resolved.warnings];
      }
      const sent =
        found ??
        (await createInTracker(
          access,
          data.destination,
          row.id,
          issue,
          trackerBody(issue, sessionTitle, data.origin),
          linearFields,
        ));
      await markIssueExportSent(
        userId,
        row.id,
        sent,
        found ? undefined : { id: data.destination, label: data.destinationLabel },
      );
      return { ok: true, ...sent, alreadySent: found !== null, warnings };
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

export const setLinearDefaults = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z
      .object({
        teamId: z.string().min(1).max(100),
        defaults: z.object({
          projectId: z.string().min(1).max(100).nullable(),
          labelIds: z.array(z.string().min(1).max(100)).max(100),
          assigneeId: z.string().min(1).max(100).nullable(),
          stateId: z.string().min(1).max(100).nullable(),
          priorityPolicy: z.enum(LINEAR_PRIORITY_POLICIES),
        }),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<LinearSettingsResult> => {
    const { clearCachedLinearMetadata, fetchLinearTeamMetadata, loadAccess, TrackerError } =
      await import("./trackers.server");
    const { getLinearSettings, saveLinearTeamDefaults } = await import("./data.server");
    let access;
    try {
      access = await loadAccess(context.user.id, "linear");
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, problem: failure.problem };
      throw failure;
    }
    if (!access) return { ok: false, message: "Linear is not connected" };
    let metadata: LinearTeamMetadata;
    try {
      metadata = await fetchLinearTeamMetadata(access, data.teamId);
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, problem: failure.problem };
      throw failure;
    }

    const stored = teamDefaultsFor(await getLinearSettings(context.user.id), data.teamId);
    const storedLabelName = (id: string) => {
      const index = stored.labelIds.indexOf(id);
      return index >= 0 ? (stored.labelNames[index] ?? id) : id;
    };

    const { projectId, assigneeId, stateId, priorityPolicy } = data.defaults;
    const labelIds: string[] = [];
    for (const id of data.defaults.labelIds) {
      if (!labelIds.includes(id)) labelIds.push(id);
    }

    const project = projectId ? metadata.projects.find((item) => item.id === projectId) : undefined;
    if (projectId && !project) {
      const name = (projectId === stored.projectId && stored.projectName) || projectId;
      return { ok: false, message: `Project "${name}" is no longer available in Linear.` };
    }
    const labelNames = new Map(metadata.labels.map((label) => [label.id, label.name]));
    const invalidLabels = labelIds.filter((id) => !labelNames.has(id));
    if (invalidLabels.length > 0) {
      const names = invalidLabels.map(storedLabelName);
      return {
        ok: false,
        message:
          names.length === 1
            ? `Label "${names.join("")}" is no longer available in Linear.`
            : `Labels no longer available in Linear: ${names.join(", ")}.`,
      };
    }
    const assignee = assigneeId
      ? metadata.members.find((item) => item.id === assigneeId)
      : undefined;
    if (assigneeId && !assignee) {
      const name = (assigneeId === stored.assigneeId && stored.assigneeName) || assigneeId;
      return { ok: false, message: `Assignee "${name}" is no longer available in Linear.` };
    }
    const state = stateId ? metadata.states.find((item) => item.id === stateId) : undefined;
    if (stateId && !state) {
      const name = (stateId === stored.stateId && stored.stateName) || stateId;
      return {
        ok: false,
        message: `Workflow state "${name}" is no longer available in Linear.`,
      };
    }

    const defaults: LinearTeamDefaults = {
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      labelIds,
      labelNames: labelIds.map((id) => labelNames.get(id) ?? id),
      assigneeId: assignee?.id ?? null,
      assigneeName: assignee?.name ?? null,
      stateId: state?.id ?? null,
      stateName: state?.name ?? null,
      priorityPolicy,
    };
    await saveLinearTeamDefaults(context.user.id, data.teamId, defaults);
    clearCachedLinearMetadata(context.user.id);
    return { ok: true };
  });

export const setLinearAiSuggestions = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ enabled: z.boolean() }).parse(input))
  .handler(async ({ data, context }): Promise<LinearSettingsResult> => {
    const { setLinearAiSuggestions: update } = await import("./data.server");
    try {
      await update(context.user.id, data.enabled);
      return { ok: true };
    } catch (failure) {
      if (failure instanceof Error && failure.message === "Tracker is not connected") {
        return { ok: false, message: "Linear is not connected" };
      }
      throw failure;
    }
  });

export const suggestLinearFields = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) =>
    z.object({ issueId: z.uuid(), teamId: z.string().min(1).max(100) }).parse(input),
  )
  .handler(async ({ data, context }): Promise<LinearSuggestionResult> => {
    const { getCachedLinearTeamMetadata, loadAccess, TrackerError } =
      await import("./trackers.server");
    const { getIssueForSend, getLinearSettings } = await import("./data.server");
    const userId = context.user.id;
    let access;
    try {
      access = await loadAccess(userId, "linear");
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, problem: failure.problem };
      throw failure;
    }
    if (!access) return { ok: false, problem: "key" };
    const blocked = linearSuggestionBlocked(await getLinearSettings(userId));
    if (blocked) return { ok: false, problem: blocked };
    const loaded = await getIssueForSend(userId, data.issueId);
    if (!loaded) throw new Error("Issue not found");
    let metadata: LinearTeamMetadata;
    try {
      metadata = await getCachedLinearTeamMetadata(userId, access, data.teamId);
    } catch (failure) {
      if (failure instanceof TrackerError) return { ok: false, problem: failure.problem };
      throw failure;
    }
    try {
      const { suggestLinearIssueFields } = await import("./ai.server");
      const raw = await suggestLinearIssueFields(
        userId,
        loaded.issue,
        loaded.sessionTitle,
        metadata,
      );
      const valid = validateLinearSuggestion(raw, metadata);
      return {
        ok: true,
        suggestion: {
          projectId: valid.projectId,
          labelIds: valid.labelIds,
          priority: valid.priority,
        },
      };
    } catch (failure) {
      const { DeepSeekError } = await import("./deepseek.server");
      if (failure instanceof DeepSeekError) return { ok: false, problem: failure.problem };
      if (failure instanceof TrackerError) return { ok: false, problem: failure.problem };
      throw failure;
    }
  });

export const disconnectTracker = createServerFn({ method: "POST" })
  .middleware([requireUser])
  .inputValidator((input) => z.object({ target }).parse(input))
  .handler(async ({ data, context }) => {
    const { removeTrackerConnection } = await import("./data.server");
    await removeTrackerConnection(context.user.id, data.target);
    if (data.target === "linear") {
      const { clearCachedLinearMetadata } = await import("./trackers.server");
      clearCachedLinearMetadata(context.user.id);
    }
  });
