import { describe, expect, it } from "vitest";
import {
  defaultLinearSettings,
  emptyTeamDefaults,
  linearFieldsSummary,
  linearOverrideKey,
  linearSuggestionBlocked,
  needsLinearMetadata,
  normalizeLinearSettings,
  policyPriority,
  priorityLabel,
  resolveLinearIssueFields,
  teamDefaultsFor,
  validateLinearSuggestion,
  withLinearOverride,
  type LinearTeamDefaults,
  type LinearTeamMetadata,
} from "@/lib/linear-fields";

const metadata: LinearTeamMetadata = {
  teamId: "team-1",
  teamName: "Mobile",
  projects: [
    { id: "p1", name: "Mobile App" },
    { id: "p2", name: "Web" },
  ],
  labels: [
    { id: "l1", name: "Bug" },
    { id: "l2", name: "iOS" },
    { id: "l3", name: "UI" },
  ],
  members: [
    { id: "m1", name: "Jan" },
    { id: "m2", name: "Sam" },
  ],
  states: [
    { id: "s1", name: "Triage", type: "triage" },
    { id: "s2", name: "Todo", type: "unstarted" },
  ],
};

const defaults: LinearTeamDefaults = {
  projectId: "p1",
  projectName: "Mobile App",
  labelIds: ["l1", "l2"],
  labelNames: ["Bug", "iOS"],
  assigneeId: "m1",
  assigneeName: "Jan",
  stateId: "s1",
  stateName: "Triage",
  priorityPolicy: "severity",
};

describe("normalizeLinearSettings", () => {
  it("returns defaults for empty, missing or corrupt values", () => {
    expect(normalizeLinearSettings(undefined)).toEqual(defaultLinearSettings());
    expect(normalizeLinearSettings({})).toEqual({ aiSuggestions: true, teams: {} });
    expect(normalizeLinearSettings("not json")).toEqual(defaultLinearSettings());
    expect(normalizeLinearSettings([])).toEqual(defaultLinearSettings());
    expect(normalizeLinearSettings({ aiSuggestions: "no", teams: "bad" })).toEqual({
      aiSuggestions: true,
      teams: {},
    });
  });

  it("accepts a JSON string and normalizes each team entry", () => {
    const stored = JSON.stringify({
      aiSuggestions: false,
      teams: {
        "team-1": {
          projectId: "p1",
          projectName: "Mobile App",
          labelIds: ["l1", "l1", "l2", ""],
          labelNames: ["Bug", "Duplicate", "iOS"],
          assigneeId: "m1",
          assigneeName: "Jan",
          stateId: "s1",
          stateName: "Triage",
          priorityPolicy: "urgent",
          extra: "ignored",
        },
        "team-2": { projectId: null, projectName: "Stale", priorityPolicy: "bogus" },
        "team-3": "not an object",
      },
    });
    const settings = normalizeLinearSettings(stored);
    expect(settings.aiSuggestions).toBe(false);
    expect(settings.teams["team-1"]).toEqual({
      projectId: "p1",
      projectName: "Mobile App",
      labelIds: ["l1", "l2"],
      labelNames: ["Bug", "iOS"],
      assigneeId: "m1",
      assigneeName: "Jan",
      stateId: "s1",
      stateName: "Triage",
      priorityPolicy: "urgent",
    });
    expect(settings.teams["team-2"]).toEqual(emptyTeamDefaults());
    expect(settings.teams["team-3"]).toBeUndefined();
  });

  it("gives a missing team its empty defaults", () => {
    const settings = normalizeLinearSettings({});
    expect(teamDefaultsFor(settings, "unknown")).toEqual(emptyTeamDefaults());
  });

  it("keeps label names aligned with their ids when stored ids repeat or names are missing", () => {
    const settings = normalizeLinearSettings({
      teams: {
        "team-1": {
          labelIds: ["l1", "l1", "l2", "l3", "l3"],
          labelNames: ["Bug", "Duplicate", "iOS", ""],
        },
      },
    });
    expect(settings.teams["team-1"]?.labelIds).toEqual(["l1", "l2", "l3"]);
    expect(settings.teams["team-1"]?.labelNames).toEqual(["Bug", "iOS", "l3"]);
  });

  it("reports whether AI suggestions are disabled", () => {
    expect(linearSuggestionBlocked(defaultLinearSettings())).toBeNull();
    expect(linearSuggestionBlocked(normalizeLinearSettings({ aiSuggestions: false }))).toBe(
      "disabled",
    );
  });
});

describe("team-scoped overrides", () => {
  it("keys overrides by team and issue, stores non-empty overrides and clears emptied ones", () => {
    const keyA = linearOverrideKey("team-a", "issue-1");
    const keyB = linearOverrideKey("team-b", "issue-1");
    expect(keyA).not.toBe(keyB);

    let overrides = withLinearOverride({}, keyA, { projectId: "p1" });
    overrides = withLinearOverride(overrides, keyA, {
      ...(overrides[keyA] ?? {}),
      labelIds: ["l1"],
    });
    expect(overrides[keyA]).toEqual({ projectId: "p1", labelIds: ["l1"] });
    expect(overrides[keyB]).toBeUndefined();

    overrides = withLinearOverride(overrides, keyB, { projectId: null });
    expect(overrides[keyA]).toEqual({ projectId: "p1", labelIds: ["l1"] });
    expect(overrides[keyB]).toEqual({ projectId: null });

    overrides = withLinearOverride(overrides, keyA, {});
    expect(overrides[keyA]).toBeUndefined();
    expect(overrides[keyB]).toEqual({ projectId: null });
  });
});

describe("resolveLinearIssueFields", () => {
  it("applies the team defaults and the severity priority", () => {
    const resolved = resolveLinearIssueFields({
      metadata,
      defaults,
      severity: "high",
    });
    expect(resolved.warnings).toEqual([]);
    expect(resolved.fields).toEqual({
      projectId: "p1",
      labelIds: ["l1", "l2"],
      assigneeId: "m1",
      stateId: "s1",
      priority: 2,
    });
  });

  it("lets a per-issue override replace or clear every field", () => {
    const resolved = resolveLinearIssueFields({
      metadata,
      defaults,
      override: {
        projectId: "p2",
        labelIds: ["l3", "l3"],
        assigneeId: null,
        stateId: "s2",
        priority: 1,
      },
      severity: "low",
    });
    expect(resolved.warnings).toEqual([]);
    expect(resolved.fields).toEqual({
      projectId: "p2",
      labelIds: ["l3"],
      stateId: "s2",
      priority: 1,
    });

    const cleared = resolveLinearIssueFields({
      metadata,
      defaults,
      override: { projectId: null, labelIds: [], assigneeId: null, stateId: null },
      severity: "critical",
    });
    expect(cleared).toEqual({
      fields: { labelIds: [], priority: 1 },
      warnings: [],
    });
  });

  it("keeps an explicit priority null or zero as policy versus explicit none", () => {
    expect(
      resolveLinearIssueFields({
        metadata: null,
        defaults,
        override: { priority: null },
        severity: "low",
      }).fields.priority,
    ).toBe(4);
    expect(
      resolveLinearIssueFields({
        metadata: null,
        defaults: { ...defaults, priorityPolicy: "urgent" },
        override: { priority: null },
        severity: "low",
      }).fields.priority,
    ).toBe(1);
    expect(
      resolveLinearIssueFields({
        metadata: null,
        defaults,
        override: { priority: 0 },
        severity: "critical",
      }).fields.priority,
    ).toBe(0);
  });

  it("maps every priority policy and severity", () => {
    expect(policyPriority("severity", "critical")).toBe(1);
    expect(policyPriority("severity", "high")).toBe(2);
    expect(policyPriority("severity", "medium")).toBe(3);
    expect(policyPriority("severity", "low")).toBe(4);
    expect(policyPriority("severity", "unknown")).toBe(0);
    expect(policyPriority("none", "critical")).toBe(0);
    expect(policyPriority("urgent", "low")).toBe(1);
    expect(policyPriority("high", "low")).toBe(2);
    expect(policyPriority("medium", "critical")).toBe(3);
    expect(policyPriority("low", "critical")).toBe(4);
    expect([0, 1, 2, 3, 4].map(priorityLabel)).toEqual([
      "No priority",
      "Urgent",
      "High",
      "Medium",
      "Low",
    ]);
  });

  it("drops stale project, label, assignee and state with warnings and keeps valid ones", () => {
    const staleDefaults: LinearTeamDefaults = {
      projectId: "p-gone",
      projectName: "Old Project",
      labelIds: ["l1", "l-gone"],
      labelNames: ["Bug", "Old Label"],
      assigneeId: "m-gone",
      assigneeName: "Gone User",
      stateId: "s-gone",
      stateName: "Old State",
      priorityPolicy: "severity",
    };
    const resolved = resolveLinearIssueFields({
      metadata,
      defaults: staleDefaults,
      severity: "medium",
    });
    expect(resolved.fields).toEqual({ labelIds: ["l1"], priority: 3 });
    expect(resolved.warnings).toEqual([
      'Project "Old Project" is no longer available in Linear; sent without it.',
      'Label "Old Label" is no longer available in Linear; sent without it.',
      'Assignee "Gone User" is no longer available in Linear; sent without it.',
      'Workflow state "Old State" is no longer available in Linear; sent without it.',
    ]);
  });

  it("uses the raw id when an override introduces an unknown id and lists several labels", () => {
    const resolved = resolveLinearIssueFields({
      metadata,
      defaults,
      override: { projectId: "p-new-gone", labelIds: ["l-gone-1", "l1", "l-gone-2"] },
      severity: "medium",
    });
    expect(resolved.fields).toEqual({
      assigneeId: "m1",
      labelIds: ["l1"],
      stateId: "s1",
      priority: 3,
    });
    expect(resolved.warnings).toEqual([
      'Project "p-new-gone" is no longer available in Linear; sent without it.',
      'Labels "l-gone-1", "l-gone-2" are no longer available in Linear; sent without them.',
    ]);
  });

  it("treats empty metadata as stale but skips validation entirely without metadata", () => {
    const empty: LinearTeamMetadata = {
      teamId: "team-1",
      teamName: "Mobile",
      projects: [],
      labels: [],
      members: [],
      states: [],
    };
    const withoutMetadata = resolveLinearIssueFields({
      metadata: null,
      defaults,
      severity: "high",
    });
    expect(withoutMetadata).toEqual({ fields: { labelIds: [], priority: 2 }, warnings: [] });

    const withEmpty = resolveLinearIssueFields({
      metadata: empty,
      defaults,
      severity: "high",
    });
    expect(withEmpty.fields).toEqual({ labelIds: [], priority: 2 });
    expect(withEmpty.warnings).toHaveLength(4);
  });

  it("prints a summary of the exact fields that will be set", () => {
    const full = resolveLinearIssueFields({ metadata, defaults, severity: "high" }).fields;
    expect(linearFieldsSummary(full, metadata)).toBe(
      "Project: Mobile App · Labels: Bug, iOS · Assignee: Jan · State: Triage · Priority: High",
    );
    expect(linearFieldsSummary({ labelIds: [], priority: 0 }, metadata)).toBe(
      "Project: None · Labels: None · Assignee: None · State: None · Priority: No priority",
    );
  });

  it("knows when metadata is needed to validate ids", () => {
    expect(needsLinearMetadata(emptyTeamDefaults(), { priority: 2 })).toBe(false);
    expect(needsLinearMetadata(defaults, { projectId: null, labelIds: [] })).toBe(true);
    expect(
      needsLinearMetadata(defaults, {
        projectId: null,
        labelIds: [],
        assigneeId: null,
        stateId: null,
      }),
    ).toBe(false);
  });
});

describe("validateLinearSuggestion", () => {
  it("keeps known ids, removes duplicates and rejects unknown ids and bad priorities", () => {
    expect(
      validateLinearSuggestion(
        { projectId: "p2", labelIds: ["l1", "l1", "l2"], priority: 2 },
        metadata,
      ),
    ).toEqual({ projectId: "p2", labelIds: ["l1", "l2"], priority: 2, dropped: [] });

    expect(
      validateLinearSuggestion(
        { projectId: "nope", labelIds: ["l1", "nope", 5], priority: 9 },
        metadata,
      ),
    ).toEqual({
      projectId: null,
      labelIds: ["l1"],
      priority: null,
      dropped: ["nope", "nope", "5", "9"],
    });

    expect(
      validateLinearSuggestion({ projectId: "p1", labelIds: [], priority: 0 }, metadata),
    ).toEqual({ projectId: "p1", labelIds: [], priority: null, dropped: ["0"] });
  });

  it("returns empty fields for null or non-object suggestions", () => {
    expect(validateLinearSuggestion(null, metadata)).toEqual({
      projectId: null,
      labelIds: [],
      priority: null,
      dropped: [],
    });
    expect(
      validateLinearSuggestion({ projectId: null, labelIds: [], priority: null }, metadata),
    ).toEqual({ projectId: null, labelIds: [], priority: null, dropped: [] });
    expect(validateLinearSuggestion("bad", metadata)).toEqual({
      projectId: null,
      labelIds: [],
      priority: null,
      dropped: [],
    });
  });
});
