import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useState } from "react";
import { DestinationPicker, useDestinations } from "@/components/destination-picker";
import { LinearIssueFieldsEditor, useLinearMetadata } from "@/components/linear-fields";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { isUnauthorizedError, notifyAuthExpired } from "@/lib/auth-errors";
import type { FullIssue, IssueExport } from "@/lib/domain";
import {
  defaultLinearSettings,
  linearOverrideKey,
  teamDefaultsFor,
  withLinearOverride,
  type LinearFieldsOverride,
} from "@/lib/linear-fields";
import { trackerBody } from "@/lib/report/issue-text";
import { TRACKERS, trackersQuery, type Target } from "@/lib/trackers";
import { sendIssue } from "@/lib/trackers.functions";

export function SendDialog({
  issues,
  exports,
  sessionTitle,
  onClose,
  onSent,
}: {
  issues: FullIssue[];
  exports: IssueExport[];
  sessionTitle: string;
  onClose: () => void;
  onSent: () => Promise<void>;
}) {
  const { data: trackers = [] } = useQuery(trackersQuery);
  const [picked, setPicked] = useState<Target | null>(null);
  const onlyConnected = trackers.length === 1 ? (trackers[0]?.target as Target) : null;
  const target = picked ?? onlyConnected ?? "github";
  const [chosen, setChosen] = useState<Record<Target, string>>({ github: "", linear: "" });
  const [results, setResults] = useState<Record<string, string>>({});
  const [overrides, setOverrides] = useState<Record<string, LinearFieldsOverride>>({});
  const [sending, setSending] = useState(false);
  const send = useServerFn(sendIssue);
  const { data } = useDestinations(target);

  const { service } = TRACKERS[target];
  const alreadySent = new Set(
    exports.filter((e) => e.target === target && e.status === "sent").map((e) => e.issue_id),
  );
  const waiting = issues.filter((issue) => !alreadySent.has(issue.id));
  const connection = trackers.find((item) => item.target === target);
  const usual = connection?.default_destination ?? "";
  const place = chosen[target] || usual;
  const destination =
    data?.status === "ok" ? data.destinations.find((item) => item.id === place) : undefined;
  const linearSettings = connection?.linear_settings ?? defaultLinearSettings();
  const linearTeamId = target === "linear" && destination ? destination.id : null;
  const metadataQuery = useLinearMetadata(linearTeamId);

  function setOverride(teamId: string, issueId: string, next: LinearFieldsOverride) {
    const key = linearOverrideKey(teamId, issueId);
    setOverrides((old) => withLinearOverride(old, key, next));
  }

  async function sendAll() {
    if (!destination) return;
    setSending(true);
    for (const issue of waiting) {
      let text: string;
      try {
        const override =
          target === "linear" ? overrides[linearOverrideKey(destination.id, issue.id)] : undefined;
        const hasFields = override != null && Object.keys(override).length > 0;
        const result = await send({
          data: {
            issueId: issue.id,
            target,
            destination: destination.id,
            destinationLabel: destination.label,
            origin: window.location.origin,
            ...(hasFields ? { fields: override } : {}),
          },
        });
        text = result.ok
          ? `Sent as ${result.ref}${result.warnings.length > 0 ? ` Note: ${result.warnings.join(" ")}` : ""}`
          : result.reason === "in-progress"
            ? "Already being sent. Check again in two minutes."
            : result.reason === "key"
              ? `Not sent. ${service} no longer accepts your key; replace it in Settings.`
              : result.reason === "access"
                ? `Not sent. Your ${service} key may not create issues there.`
                : `Not sent. ${service} didn't accept it; try again.`;
      } catch (error) {
        if (isUnauthorizedError(error)) {
          notifyAuthExpired();
          text = "Sign in again to send issues.";
        } else {
          text = "Not confirmed. Try again; it won't be created twice.";
        }
      }
      setResults((old) => ({ ...old, [`${target}:${issue.id}`]: text }));
    }
    await onSent();
    setSending(false);
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !sending && onClose()}>
      <DialogContent className="flex max-h-[85vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>
            Send {issues.length} {issues.length === 1 ? "issue" : "issues"}
          </DialogTitle>
          <DialogDescription>
            Check the text below. Screenshots stay private; each issue links to its moment in your
            recording.
          </DialogDescription>
        </DialogHeader>
        <ToggleGroup
          type="single"
          variant="outline"
          className="justify-start"
          value={target}
          onValueChange={(value) => value && setPicked(value as Target)}
        >
          <ToggleGroupItem value="github">GitHub</ToggleGroupItem>
          <ToggleGroupItem value="linear">Linear</ToggleGroupItem>
        </ToggleGroup>

        {data?.status === "not-connected" ? (
          <p className="rounded-md bg-secondary px-3 py-2 text-sm">
            {service} isn't connected yet.{" "}
            <Link to="/settings" className="font-medium underline underline-offset-4">
              Connect it in Settings
            </Link>
          </p>
        ) : (
          <DestinationPicker
            target={target}
            label={target === "github" ? "Repository" : "Team"}
            value={place}
            onChange={(item) => setChosen((old) => ({ ...old, [target]: item.id }))}
          />
        )}

        <ul className="min-h-0 flex-1 overflow-y-auto border-y">
          {issues.map((issue) => (
            <li key={issue.id} className="border-b py-2 last:border-0">
              <details>
                <summary className="cursor-pointer font-medium">{issue.title}</summary>
                <pre className="mt-2 whitespace-pre-wrap rounded-md bg-secondary p-3 font-sans text-sm">
                  {trackerBody(issue, sessionTitle, window.location.origin)}
                </pre>
                {target === "linear" &&
                  !alreadySent.has(issue.id) &&
                  linearTeamId &&
                  (metadataQuery.data?.status === "ok" ? (
                    <LinearIssueFieldsEditor
                      key={`${linearTeamId}:${issue.id}`}
                      issue={issue}
                      teamId={linearTeamId}
                      metadata={metadataQuery.data.metadata}
                      defaults={teamDefaultsFor(linearSettings, linearTeamId)}
                      override={overrides[linearOverrideKey(linearTeamId, issue.id)]}
                      onChange={(next) => setOverride(linearTeamId, issue.id, next)}
                      aiEnabled={linearSettings.aiSuggestions}
                    />
                  ) : metadataQuery.isPending ? (
                    <p className="mt-2 text-xs text-muted-foreground">Loading Linear fields…</p>
                  ) : (
                    <p className="mt-2 text-xs text-muted-foreground">
                      Linear fields couldn't be loaded right now. Saved defaults are still applied
                      when sending, or left out with a note if Linear can't verify them.
                    </p>
                  ))}
              </details>
              <p role="status" className="text-sm text-muted-foreground">
                {results[`${target}:${issue.id}`] ??
                  (alreadySent.has(issue.id) ? `Already in ${service}` : "")}
              </p>
            </li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={sending}>
            Close
          </Button>
          <Button onClick={sendAll} disabled={!destination || sending || waiting.length === 0}>
            {sending ? "Sending…" : `Send ${waiting.length} to ${service}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
