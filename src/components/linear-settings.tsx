import { useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useId, useState } from "react";
import { toast } from "sonner";
import { useLinearMetadata } from "@/components/linear-fields";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { TrackerSummary } from "@/lib/domain";
import {
  emptyTeamDefaults,
  type LinearPriorityPolicy,
  type LinearTeamDefaults,
  type LinearTeamMetadata,
} from "@/lib/linear-fields";
import type { TrackerProblem } from "@/lib/trackers";
import { setLinearAiSuggestions, setLinearDefaults } from "@/lib/trackers.functions";

const NONE = "__none";

const POLICY_OPTIONS: { value: LinearPriorityPolicy; label: string }[] = [
  { value: "severity", label: "From issue severity" },
  { value: "none", label: "No priority" },
  { value: "urgent", label: "Urgent" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

function problemMessage(problem: TrackerProblem): string {
  return problem === "key"
    ? "Linear doesn't recognise your key. Replace it in Settings."
    : problem === "access"
      ? "Your Linear key can't read this team's fields."
      : "Linear didn't answer. Please try again.";
}

/** Linear-only settings under the connection: AI toggle and per-team defaults. */
export function LinearConnectionSettings({ connection }: { connection: TrackerSummary }) {
  const queryClient = useQueryClient();
  const toggleAi = useServerFn(setLinearAiSuggestions);
  const aiId = useId();
  const [aiBusy, setAiBusy] = useState(false);
  const teamId = connection.default_destination;

  async function changeAi(enabled: boolean) {
    setAiBusy(true);
    try {
      const result = await toggleAi({ data: { enabled } });
      if (!result.ok) {
        toast.error("problem" in result ? problemMessage(result.problem) : result.message);
        return;
      }
      await queryClient.invalidateQueries({ queryKey: ["trackers"] });
      toast.success(enabled ? "AI suggestions turned on" : "AI suggestions turned off");
    } catch (error) {
      console.error(error);
      toast.error("That could not be saved. Please try again.");
    } finally {
      setAiBusy(false);
    }
  }

  return (
    <div className="space-y-4 border-t pt-4">
      <div className="flex items-start justify-between gap-4 rounded-md border p-3">
        <div className="space-y-0.5">
          <Label htmlFor={aiId} className="text-sm font-medium">
            Suggest Linear fields with AI
          </Label>
          <p className="text-xs text-muted-foreground">
            Adds a “Suggest with AI” button for each issue in the send dialog. Nothing is sent to
            DeepSeek unless you click it.
          </p>
        </div>
        <Switch
          id={aiId}
          checked={connection.linear_settings.aiSuggestions}
          disabled={aiBusy}
          onCheckedChange={(checked) => void changeAi(checked)}
        />
      </div>
      {teamId ? (
        <LinearDefaultsForm
          key={`${teamId}:${JSON.stringify(connection.linear_settings.teams[teamId] ?? null)}`}
          teamId={teamId}
          saved={connection.linear_settings.teams[teamId]}
        />
      ) : (
        <p className="text-sm text-muted-foreground">
          Choose a default team to configure Linear defaults.
        </p>
      )}
    </div>
  );
}

function LinearDefaultsForm({
  teamId,
  saved,
}: {
  teamId: string;
  saved: LinearTeamDefaults | undefined;
}) {
  const query = useLinearMetadata(teamId);
  if (query.isPending) {
    return <p className="text-sm text-muted-foreground">Loading Linear fields…</p>;
  }
  const result = query.data;
  if (!result || result.status !== "ok") {
    const status = result?.status;
    return (
      <p role="alert" className="text-sm">
        {status === "not-connected"
          ? "Linear isn't connected."
          : status === "key"
            ? "Linear no longer accepts your key. Replace it to keep sending issues."
            : status === "access"
              ? "Your Linear key can't read this team's fields."
              : "Linear didn't answer."}{" "}
        {status !== "not-connected" && (
          <button
            type="button"
            className="cursor-pointer underline underline-offset-4"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            Try again
          </button>
        )}
      </p>
    );
  }
  return <DefaultsEditor teamId={teamId} metadata={result.metadata} saved={saved} />;
}

function DefaultsEditor({
  teamId,
  metadata,
  saved,
}: {
  teamId: string;
  metadata: LinearTeamMetadata;
  saved: LinearTeamDefaults | undefined;
}) {
  const queryClient = useQueryClient();
  const saveDefaults = useServerFn(setLinearDefaults);
  const ids = useId();
  const base = saved ?? emptyTeamDefaults();

  const initialProject =
    base.projectId && metadata.projects.some((item) => item.id === base.projectId)
      ? base.projectId
      : null;
  const initialLabels = base.labelIds.filter((id) =>
    metadata.labels.some((item) => item.id === id),
  );
  const initialAssignee =
    base.assigneeId && metadata.members.some((item) => item.id === base.assigneeId)
      ? base.assigneeId
      : null;
  const initialState =
    base.stateId && metadata.states.some((item) => item.id === base.stateId) ? base.stateId : null;

  const stale = [
    ...(base.projectId && !initialProject
      ? [`Project "${base.projectName ?? base.projectId}"`]
      : []),
    ...base.labelIds.flatMap((id, index) =>
      metadata.labels.some((item) => item.id === id)
        ? []
        : [`Label "${base.labelNames[index] ?? id}"`],
    ),
    ...(base.assigneeId && !initialAssignee
      ? [`Assignee "${base.assigneeName ?? base.assigneeId}"`]
      : []),
    ...(base.stateId && !initialState
      ? [`Workflow state "${base.stateName ?? base.stateId}"`]
      : []),
  ];

  const [projectId, setProjectId] = useState<string | null>(initialProject);
  const [labelIds, setLabelIds] = useState<string[]>(initialLabels);
  const [assigneeId, setAssigneeId] = useState<string | null>(initialAssignee);
  const [stateId, setStateId] = useState<string | null>(initialState);
  const [priorityPolicy, setPriorityPolicy] = useState<LinearPriorityPolicy>(base.priorityPolicy);
  const [dirty, setDirty] = useState(stale.length > 0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const result = await saveDefaults({
        data: {
          teamId,
          defaults: { projectId, labelIds, assigneeId, stateId, priorityPolicy },
        },
      });
      if (!result.ok) {
        setError("problem" in result ? problemMessage(result.problem) : result.message);
        return;
      }
      toast.success("Linear defaults saved");
      setDirty(false);
      await queryClient.invalidateQueries({ queryKey: ["trackers"] });
    } catch (failure) {
      console.error(failure);
      setError("That could not be saved. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3 rounded-md border p-3">
      <div>
        <h3 className="font-medium">Defaults for {metadata.teamName}</h3>
        <p className="text-xs text-muted-foreground">
          Applied to every issue sent to this team, unless changed for one issue in the send dialog.
        </p>
      </div>
      {stale.length > 0 && (
        <p role="status" className="rounded-md border border-destructive/40 px-3 py-2 text-xs">
          No longer in Linear and will be skipped: {stale.join(", ")}. Saving removes them from
          these defaults.
        </p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor={`${ids}-project`}>Project</Label>
          <Select
            value={projectId ?? NONE}
            onValueChange={(next) => {
              setProjectId(next === NONE ? null : next);
              setDirty(true);
            }}
          >
            <SelectTrigger id={`${ids}-project`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {metadata.projects.map((project) => (
                <SelectItem key={project.id} value={project.id}>
                  {project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${ids}-assignee`}>Assignee</Label>
          <Select
            value={assigneeId ?? NONE}
            onValueChange={(next) => {
              setAssigneeId(next === NONE ? null : next);
              setDirty(true);
            }}
          >
            <SelectTrigger id={`${ids}-assignee`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {metadata.members.map((member) => (
                <SelectItem key={member.id} value={member.id}>
                  {member.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${ids}-state`}>Workflow state</Label>
          <Select
            value={stateId ?? NONE}
            onValueChange={(next) => {
              setStateId(next === NONE ? null : next);
              setDirty(true);
            }}
          >
            <SelectTrigger id={`${ids}-state`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE}>None</SelectItem>
              {metadata.states.map((state) => (
                <SelectItem key={state.id} value={state.id}>
                  {state.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${ids}-policy`}>Priority</Label>
          <Select
            value={priorityPolicy}
            onValueChange={(next) => {
              setPriorityPolicy(next as LinearPriorityPolicy);
              setDirty(true);
            }}
          >
            <SelectTrigger id={`${ids}-policy`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {POLICY_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label>Labels</Label>
        {metadata.labels.length === 0 ? (
          <p className="text-xs text-muted-foreground">No labels available for this team.</p>
        ) : (
          <div className="grid max-h-40 gap-1.5 overflow-y-auto rounded-md border p-2 sm:grid-cols-2">
            {metadata.labels.map((label) => (
              <label key={label.id} className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={labelIds.includes(label.id)}
                  onCheckedChange={(checked) => {
                    setLabelIds((old) =>
                      checked === true
                        ? old.includes(label.id)
                          ? old
                          : [...old, label.id]
                        : old.filter((id) => id !== label.id),
                    );
                    setDirty(true);
                  }}
                />
                <span>{label.name}</span>
              </label>
            ))}
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="button" disabled={!dirty || saving} onClick={() => void save()}>
        {saving ? "Saving…" : "Save Linear defaults"}
      </Button>
    </div>
  );
}
