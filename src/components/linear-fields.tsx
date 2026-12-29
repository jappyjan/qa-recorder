import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { useId, useState } from "react";
import { toast } from "sonner";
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
import type { Issue } from "@/lib/domain";
import {
  linearFieldsSummary,
  resolveLinearIssueFields,
  type LinearFieldsOverride,
  type LinearTeamDefaults,
  type LinearTeamMetadata,
} from "@/lib/linear-fields";
import type { TrackerProblem } from "@/lib/trackers";
import { getLinearMetadata, suggestLinearFields } from "@/lib/trackers.functions";

const NONE = "__none";
const DEFAULT_PRIORITY = "__default";
type SuggestionProblem = TrackerProblem | "balance" | "busy" | "disabled";

function problemText(problem: SuggestionProblem): string {
  switch (problem) {
    case "key":
      return "A saved key was refused. Check Linear in Settings and the DeepSeek key.";
    case "access":
      return "Your Linear key can't read this team's fields.";
    case "balance":
      return "Your DeepSeek balance is used up.";
    case "busy":
      return "DeepSeek is busy. Please try again.";
    case "disabled":
      return "AI suggestions are turned off in Settings.";
    default:
      return "Suggestions could not be loaded. Please try again.";
  }
}

export function useLinearMetadata(teamId: string | null | undefined) {
  const load = useServerFn(getLinearMetadata);
  return useQuery({
    queryKey: ["linear-metadata", teamId],
    queryFn: () => load({ data: { teamId: teamId as string } }),
    enabled: Boolean(teamId),
    staleTime: 60_000,
  });
}

const PRIORITY_OPTIONS = [
  { value: "0", label: "No priority" },
  { value: "1", label: "Urgent" },
  { value: "2", label: "High" },
  { value: "3", label: "Medium" },
  { value: "4", label: "Low" },
];

/** Per-issue Linear fields preview plus optional overrides and AI suggestions. */
export function LinearIssueFieldsEditor({
  issue,
  teamId,
  metadata,
  defaults,
  override,
  onChange,
  aiEnabled,
}: {
  issue: Pick<Issue, "id" | "severity">;
  teamId: string;
  metadata: LinearTeamMetadata;
  defaults: LinearTeamDefaults;
  override: LinearFieldsOverride | undefined;
  onChange: (next: LinearFieldsOverride) => void;
  aiEnabled: boolean;
}) {
  const ids = useId();
  const suggest = useServerFn(suggestLinearFields);
  const [suggesting, setSuggesting] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const { fields, warnings } = resolveLinearIssueFields({
    metadata,
    defaults,
    override,
    severity: issue.severity,
  });

  const hasOverride = override != null && Object.keys(override).length > 0;
  const update = (patch: LinearFieldsOverride) => {
    onChange({ ...(override ?? {}), ...patch });
  };

  const projectValue =
    override?.projectId !== undefined
      ? override.projectId && metadata.projects.some((item) => item.id === override.projectId)
        ? override.projectId
        : NONE
      : defaults.projectId && metadata.projects.some((item) => item.id === defaults.projectId)
        ? defaults.projectId
        : NONE;

  const rawLabelIds = override?.labelIds !== undefined ? override.labelIds : defaults.labelIds;
  const checkedLabels = rawLabelIds.filter((id) => metadata.labels.some((item) => item.id === id));

  const rawAssignee =
    override?.assigneeId !== undefined ? override.assigneeId : defaults.assigneeId;
  const assigneeValue =
    rawAssignee && metadata.members.some((item) => item.id === rawAssignee) ? rawAssignee : NONE;

  const rawState = override?.stateId !== undefined ? override.stateId : defaults.stateId;
  const stateValue =
    rawState && metadata.states.some((item) => item.id === rawState) ? rawState : NONE;

  const priorityValue =
    typeof override?.priority === "number" ? String(override.priority) : DEFAULT_PRIORITY;

  async function askAi() {
    setSuggesting(true);
    setNote(null);
    try {
      const result = await suggest({ data: { issueId: issue.id, teamId } });
      if (!result.ok) {
        toast.error(problemText(result.problem));
        return;
      }
      const { projectId, labelIds, priority } = result.suggestion;
      const patch: LinearFieldsOverride = {};
      if (projectId) patch.projectId = projectId;
      if (labelIds.length > 0) patch.labelIds = labelIds;
      if (priority !== null) patch.priority = priority;
      if (Object.keys(patch).length === 0) {
        setNote("No confident suggestions — defaults kept.");
        return;
      }
      onChange({ ...(override ?? {}), ...patch });
      setNote("Suggestions applied — review before sending.");
      toast.success("Suggestions applied — review before sending.");
    } catch (error) {
      console.error(error);
      toast.error("Suggestions could not be loaded. Please try again.");
    } finally {
      setSuggesting(false);
    }
  }

  return (
    <div className="mt-2 space-y-2 rounded-md border bg-background p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">Linear fields</p>
        {aiEnabled && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={suggesting}
            onClick={() => void askAi()}
          >
            {suggesting ? "Suggesting…" : "Suggest with AI"}
          </Button>
        )}
      </div>
      <p className="text-muted-foreground">{linearFieldsSummary(fields, metadata)}</p>
      {warnings.length > 0 && (
        <ul className="space-y-0.5 text-xs text-destructive">
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      <details>
        <summary className="cursor-pointer text-muted-foreground">Change fields</summary>
        <div className="mt-3 space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${ids}-project`}>Project</Label>
              <Select
                value={projectValue}
                onValueChange={(next) => update({ projectId: next === NONE ? null : next })}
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
                value={assigneeValue}
                onValueChange={(next) => update({ assigneeId: next === NONE ? null : next })}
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
                value={stateValue}
                onValueChange={(next) => update({ stateId: next === NONE ? null : next })}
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
              <Label htmlFor={`${ids}-priority`}>Priority</Label>
              <Select
                value={priorityValue}
                onValueChange={(next) =>
                  update({ priority: next === DEFAULT_PRIORITY ? null : Number(next) })
                }
              >
                <SelectTrigger id={`${ids}-priority`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={DEFAULT_PRIORITY}>Default (from settings)</SelectItem>
                  {PRIORITY_OPTIONS.map((option) => (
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
                      checked={checkedLabels.includes(label.id)}
                      onCheckedChange={(checked) =>
                        update({
                          labelIds:
                            checked === true
                              ? checkedLabels.includes(label.id)
                                ? checkedLabels
                                : [...checkedLabels, label.id]
                              : checkedLabels.filter((id) => id !== label.id),
                        })
                      }
                    />
                    <span>{label.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          {hasOverride && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => {
                onChange({});
                setNote(null);
              }}
            >
              Reset to settings defaults
            </Button>
          )}
        </div>
      </details>
    </div>
  );
}
