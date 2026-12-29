import { useLayoutEffect, useRef } from "react";
import { SeverityBars } from "@/components/severity-bars";
import { Checkbox } from "@/components/ui/checkbox";
import { SOURCE_LABELS, formatTime, type FullIssue, type IssueExport } from "@/lib/domain";
import { issueSources } from "@/lib/report/issue-text";

export function IssueList({
  issues,
  exports,
  picked,
  focusId,
  onPick,
  onSelect,
}: {
  issues: FullIssue[];
  exports: IssueExport[];
  picked: Set<string>;
  focusId?: string | null;
  onPick: (id: string, on: boolean) => void;
  onSelect: (issue: FullIssue) => void;
}) {
  const focusRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (focusId) focusRef.current?.focus({ preventScroll: true });
  }, [focusId]);
  return (
    <ul className="border-t">
      {issues.map((issue) => {
        const sent = exports.filter((item) => item.issue_id === issue.id && item.status === "sent");
        return (
          <li key={issue.id} className="flex items-start gap-3 border-b py-3">
            <Checkbox
              className="mt-1"
              aria-label={`Select ${issue.title}`}
              checked={picked.has(issue.id)}
              onCheckedChange={(on) => onPick(issue.id, on === true)}
            />
            <button
              ref={issue.id === focusId ? focusRef : undefined}
              type="button"
              onClick={() => onSelect(issue)}
              className="group min-w-0 flex-1 cursor-pointer text-left"
            >
              <span className="block font-medium leading-snug underline-offset-4 group-hover:underline">
                {issue.title}
              </span>
              <span className="mt-1 flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                <span className="font-mono">{formatTime(issue.at_ms)}</span>
                <SeverityBars severity={issue.severity} />
                <span className="capitalize">{issue.type}</span>
                {issueSources(issue).map((source) => (
                  <span key={source}>{SOURCE_LABELS[source]}</span>
                ))}
                {sent.map((item) => (
                  <span key={item.id} className="font-medium text-foreground">
                    {item.target === "github" ? "GitHub" : "Linear"} {item.external_ref}
                  </span>
                ))}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
