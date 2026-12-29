/**
 * Linear issue field defaults, per-issue overrides and AI suggestions.
 * Pure and client-safe so the send dialog can preview exactly what will be sent.
 */

export const LINEAR_PRIORITY_POLICIES = [
  "severity",
  "none",
  "urgent",
  "high",
  "medium",
  "low",
] as const;
export type LinearPriorityPolicy = (typeof LINEAR_PRIORITY_POLICIES)[number];

/** Per-team defaults for the fields added to every issue sent to that team. */
export interface LinearTeamDefaults {
  projectId: string | null;
  projectName: string | null;
  labelIds: string[];
  labelNames: string[];
  assigneeId: string | null;
  assigneeName: string | null;
  stateId: string | null;
  stateName: string | null;
  priorityPolicy: LinearPriorityPolicy;
}

export interface LinearSettings {
  aiSuggestions: boolean;
  teams: Record<string, LinearTeamDefaults>;
}

export interface LinearProject {
  id: string;
  name: string;
}

export interface LinearLabel {
  id: string;
  name: string;
  color?: string;
}

export interface LinearMember {
  id: string;
  name: string;
}

export interface LinearState {
  id: string;
  name: string;
  type: string;
}

/** What the Linear API says exists for one team, fetched fresh before validating. */
export interface LinearTeamMetadata {
  teamId: string;
  teamName: string;
  projects: LinearProject[];
  labels: LinearLabel[];
  members: LinearMember[];
  states: LinearState[];
}

/** Per-issue override: a missing key keeps the default, null/[] explicitly clears it. */
export interface LinearFieldsOverride {
  projectId?: string | null | undefined;
  labelIds?: string[] | undefined;
  assigneeId?: string | null | undefined;
  stateId?: string | null | undefined;
  /** null/undefined means "use the team's priority policy"; 0..4 is explicit. */
  priority?: number | null | undefined;
}

export interface LinearIssueFields {
  projectId?: string;
  labelIds: string[];
  assigneeId?: string;
  stateId?: string;
  priority: number;
}

/** Overrides belong to one Linear team, so switching teams never carries fields over. */
export function linearOverrideKey(teamId: string, issueId: string): string {
  return `${teamId}:${issueId}`;
}

/** Stores or clears one issue's override under its team-scoped key. */
export function withLinearOverride(
  overrides: Record<string, LinearFieldsOverride>,
  key: string,
  next: LinearFieldsOverride,
): Record<string, LinearFieldsOverride> {
  if (Object.keys(next).length === 0) {
    const copy = { ...overrides };
    delete copy[key];
    return copy;
  }
  return { ...overrides, [key]: next };
}

/** Server-side guard: suggestions are opt-in and can be switched off in Settings. */
export function linearSuggestionBlocked(settings: LinearSettings): "disabled" | null {
  return settings.aiSuggestions ? null : "disabled";
}

const PRIORITY_BY_SEVERITY: Record<string, number> = {
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
};

const PRIORITY_LABELS: Record<number, string> = {
  0: "No priority",
  1: "Urgent",
  2: "High",
  3: "Medium",
  4: "Low",
};

/** Linear priority for an issue severity, matching the app's original mapping. */
export function severityPriority(severity: string): number {
  return PRIORITY_BY_SEVERITY[severity] ?? 0;
}

export function priorityLabel(priority: number): string {
  return PRIORITY_LABELS[priority] ?? "No priority";
}

/** Summary line of the exact Linear fields that will be sent for one issue. */
export function linearFieldsSummary(
  fields: LinearIssueFields,
  metadata: LinearTeamMetadata,
): string {
  const project = fields.projectId
    ? (metadata.projects.find((item) => item.id === fields.projectId)?.name ?? fields.projectId)
    : null;
  const labels = fields.labelIds.map(
    (id) => metadata.labels.find((item) => item.id === id)?.name ?? id,
  );
  const assignee = fields.assigneeId
    ? (metadata.members.find((item) => item.id === fields.assigneeId)?.name ?? fields.assigneeId)
    : null;
  const state = fields.stateId
    ? (metadata.states.find((item) => item.id === fields.stateId)?.name ?? fields.stateId)
    : null;
  return [
    `Project: ${project ?? "None"}`,
    `Labels: ${labels.length > 0 ? labels.join(", ") : "None"}`,
    `Assignee: ${assignee ?? "None"}`,
    `State: ${state ?? "None"}`,
    `Priority: ${priorityLabel(fields.priority)}`,
  ].join(" · ");
}

/** Linear priority for a team's policy, where "severity" follows the issue's severity. */
export function policyPriority(policy: LinearPriorityPolicy, severity: string): number {
  switch (policy) {
    case "none":
      return 0;
    case "urgent":
      return 1;
    case "high":
      return 2;
    case "medium":
      return 3;
    case "low":
      return 4;
    default:
      return severityPriority(severity);
  }
}

export function emptyTeamDefaults(): LinearTeamDefaults {
  return {
    projectId: null,
    projectName: null,
    labelIds: [],
    labelNames: [],
    assigneeId: null,
    assigneeName: null,
    stateId: null,
    stateName: null,
    priorityPolicy: "severity",
  };
}

export function defaultLinearSettings(): LinearSettings {
  return { aiSuggestions: true, teams: {} };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function labelPairs(idsRaw: unknown, namesRaw: unknown): { ids: string[]; names: string[] } {
  const ids = Array.isArray(idsRaw) ? idsRaw : [];
  const names = Array.isArray(namesRaw) ? namesRaw : [];
  const outIds: string[] = [];
  const outNames: string[] = [];
  ids.forEach((rawId, index) => {
    if (typeof rawId !== "string" || !rawId.trim() || outIds.includes(rawId)) return;
    outIds.push(rawId);
    outNames.push(stringOrNull(names[index]) ?? rawId);
  });
  return { ids: outIds, names: outNames };
}

function isPriorityPolicy(value: unknown): value is LinearPriorityPolicy {
  return (
    typeof value === "string" && (LINEAR_PRIORITY_POLICIES as readonly string[]).includes(value)
  );
}

function normalizeTeamDefaults(raw: unknown): LinearTeamDefaults {
  const record = asRecord(raw);
  if (!record) return emptyTeamDefaults();
  const projectId = stringOrNull(record["projectId"]);
  const assigneeId = stringOrNull(record["assigneeId"]);
  const stateId = stringOrNull(record["stateId"]);
  const labels = labelPairs(record["labelIds"], record["labelNames"]);
  const policy = record["priorityPolicy"];
  return {
    projectId,
    projectName: projectId ? stringOrNull(record["projectName"]) : null,
    labelIds: labels.ids,
    labelNames: labels.names,
    assigneeId,
    assigneeName: assigneeId ? stringOrNull(record["assigneeName"]) : null,
    stateId,
    stateName: stateId ? stringOrNull(record["stateName"]) : null,
    priorityPolicy: isPriorityPolicy(policy) ? policy : "severity",
  };
}

/** Reads stored JSON tolerantly: missing or corrupt shapes fall back to defaults. */
export function normalizeLinearSettings(raw: unknown): LinearSettings {
  const root = asRecord(raw);
  if (!root) return defaultLinearSettings();
  const teams: Record<string, LinearTeamDefaults> = {};
  const rawTeams = asRecord(root["teams"]);
  if (rawTeams) {
    for (const [teamId, value] of Object.entries(rawTeams)) {
      if (!teamId.trim()) continue;
      const record = asRecord(value);
      if (record) teams[teamId] = normalizeTeamDefaults(record);
    }
  }
  return {
    aiSuggestions: typeof root["aiSuggestions"] === "boolean" ? root["aiSuggestions"] : true,
    teams,
  };
}

export function teamDefaultsFor(settings: LinearSettings, teamId: string): LinearTeamDefaults {
  return settings.teams[teamId] ?? emptyTeamDefaults();
}

/** Whether resolving the merged defaults/override needs metadata to validate any id. */
export function needsLinearMetadata(
  defaults: LinearTeamDefaults,
  override?: LinearFieldsOverride | null | undefined,
): boolean {
  const pick = (key: "projectId" | "assigneeId" | "stateId") =>
    override && override[key] !== undefined ? override[key] : defaults[key];
  const labelIds =
    override && override.labelIds !== undefined ? override.labelIds : defaults.labelIds;
  return Boolean(pick("projectId") || pick("assigneeId") || pick("stateId") || labelIds.length > 0);
}

function resolvePriority(
  override: number | null | undefined,
  policy: LinearPriorityPolicy,
  severity: string,
): number {
  if (
    typeof override === "number" &&
    Number.isInteger(override) &&
    override >= 0 &&
    override <= 4
  ) {
    return override;
  }
  return policyPriority(policy, severity);
}

export interface ResolveLinearIssueFieldsInput {
  metadata: LinearTeamMetadata | null;
  defaults: LinearTeamDefaults;
  override?: LinearFieldsOverride | null | undefined;
  severity: string;
}

export interface ResolvedLinearIssueFields {
  fields: LinearIssueFields;
  warnings: string[];
}

/**
 * Merges team defaults with a per-issue override and checks every id against the current
 * Linear metadata. Stale ids are dropped with a readable warning instead of failing the send.
 * With no metadata at all only the priority is resolved; the caller adds the warning.
 */
export function resolveLinearIssueFields({
  metadata,
  defaults,
  override,
  severity,
}: ResolveLinearIssueFieldsInput): ResolvedLinearIssueFields {
  const warnings: string[] = [];
  const priority = resolvePriority(override?.priority, defaults.priorityPolicy, severity);
  const fields: LinearIssueFields = { labelIds: [], priority };
  if (!metadata) return { fields, warnings };

  const hasOverride = (key: keyof LinearFieldsOverride) =>
    override != null && override[key] !== undefined;

  const projects = new Map(metadata.projects.map((project) => [project.id, project.name]));
  const labels = new Map(metadata.labels.map((label) => [label.id, label.name]));
  const members = new Map(metadata.members.map((member) => [member.id, member.name]));
  const states = new Map(metadata.states.map((state) => [state.id, state.name]));

  const projectId = hasOverride("projectId") ? (override?.projectId ?? null) : defaults.projectId;
  if (projectId) {
    if (projects.has(projectId)) fields.projectId = projectId;
    else {
      const name = (projectId === defaults.projectId && defaults.projectName) || projectId;
      warnings.push(`Project "${name}" is no longer available in Linear; sent without it.`);
    }
  }

  const defaultLabelNames = new Map(
    defaults.labelIds.map((id, index) => [id, defaults.labelNames[index] ?? id]),
  );
  const requestedLabels = hasOverride("labelIds") ? (override?.labelIds ?? []) : defaults.labelIds;
  const keptLabels: string[] = [];
  const missingLabels: string[] = [];
  for (const id of requestedLabels) {
    if (keptLabels.includes(id)) continue;
    if (labels.has(id)) keptLabels.push(id);
    else if (!missingLabels.includes(id)) missingLabels.push(id);
  }
  fields.labelIds = keptLabels;
  if (missingLabels.length > 0) {
    const names = missingLabels.map((id) => `"${defaultLabelNames.get(id) ?? id}"`).join(", ");
    warnings.push(
      missingLabels.length === 1
        ? `Label ${names} is no longer available in Linear; sent without it.`
        : `Labels ${names} are no longer available in Linear; sent without them.`,
    );
  }

  const assigneeId = hasOverride("assigneeId")
    ? (override?.assigneeId ?? null)
    : defaults.assigneeId;
  if (assigneeId) {
    if (members.has(assigneeId)) fields.assigneeId = assigneeId;
    else {
      const name = (assigneeId === defaults.assigneeId && defaults.assigneeName) || assigneeId;
      warnings.push(`Assignee "${name}" is no longer available in Linear; sent without it.`);
    }
  }

  const stateId = hasOverride("stateId") ? (override?.stateId ?? null) : defaults.stateId;
  if (stateId) {
    if (states.has(stateId)) fields.stateId = stateId;
    else {
      const name = (stateId === defaults.stateId && defaults.stateName) || stateId;
      warnings.push(`Workflow state "${name}" is no longer available in Linear; sent without it.`);
    }
  }

  return { fields, warnings };
}

export interface ValidatedLinearSuggestion {
  projectId: string | null;
  labelIds: string[];
  priority: number | null;
  dropped: string[];
}

/** Keeps only ids the team actually has; anything unknown is dropped, never invented. */
export function validateLinearSuggestion(
  raw: unknown,
  metadata: LinearTeamMetadata,
): ValidatedLinearSuggestion {
  const dropped: string[] = [];
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const projectIds = new Set(metadata.projects.map((project) => project.id));
  const labelIds = new Set(metadata.labels.map((label) => label.id));

  let projectId: string | null = null;
  const rawProject = record["projectId"];
  if (typeof rawProject === "string" && rawProject.trim()) {
    if (projectIds.has(rawProject)) projectId = rawProject;
    else dropped.push(rawProject);
  } else if (rawProject !== null && rawProject !== undefined && rawProject !== "") {
    dropped.push(String(rawProject));
  }

  const keptLabels: string[] = [];
  const rawLabels = record["labelIds"];
  if (Array.isArray(rawLabels)) {
    for (const item of rawLabels) {
      if (typeof item !== "string") {
        dropped.push(String(item));
        continue;
      }
      if (!labelIds.has(item)) {
        dropped.push(item);
        continue;
      }
      if (!keptLabels.includes(item)) keptLabels.push(item);
    }
  }

  let priority: number | null = null;
  const rawPriority = record["priority"];
  if (
    typeof rawPriority === "number" &&
    Number.isInteger(rawPriority) &&
    rawPriority >= 1 &&
    rawPriority <= 4
  ) {
    priority = rawPriority;
  } else if (rawPriority !== null && rawPriority !== undefined) {
    dropped.push(String(rawPriority));
  }

  return { projectId, labelIds: keptLabels, priority, dropped };
}
