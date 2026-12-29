import { Occasions } from "./occasions";
import { ArrowLeft, ExternalLink, Unlink } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { ShotImage } from "@/components/shot-image";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  ISSUE_TYPES,
  SEVERITIES,
  SOURCE_LABELS,
  formatTime,
  parseRegion,
  type FullIssue,
  type IssueExport,
  type Sighting,
} from "@/lib/domain";
import type { LogIssueLink } from "@/lib/log-schema";

export interface IssueFields {
  title: string;
  description: string;
  steps: string;
  expected: string;
  actual: string;
  notes: string;
  type: string;
  severity: string;
}

const EMPTY: IssueFields = {
  title: "",
  description: "",
  steps: "",
  expected: "",
  actual: "",
  notes: "",
  type: "visual",
  severity: "medium",
};

const LONG_FIELDS = [
  { key: "description", label: "Description", rows: 3 },
  { key: "steps", label: "Steps", rows: 3 },
  { key: "expected", label: "Expected", rows: 2 },
  { key: "actual", label: "Actual", rows: 2 },
  { key: "notes", label: "Notes", rows: 3 },
] as const;

/** Edits an existing issue, or writes a new one when `issue` is null. */
export function IssueEditor({
  issue,
  atMs,
  exports,
  onSave,
  onStatus,
  onSeek,
  onSeparate,
  onClose,
  logLinks = [],
  onUnlinkLog,
  onSeekLog,
}: {
  issue: FullIssue | null;
  atMs: number;
  exports: IssueExport[];
  onSave: (fields: IssueFields) => Promise<void>;
  onStatus?: (status: "open" | "dismissed") => Promise<void>;
  onSeek?: (ms: number) => void;
  onSeparate?: (sighting: Sighting) => Promise<void>;
  onClose: () => void;
  logLinks?: LogIssueLink[];
  onUnlinkLog?: (link: LogIssueLink) => Promise<void>;
  onSeekLog?: (ms: number) => void;
}) {
  const [fields, setFields] = useState<IssueFields>(() =>
    issue
      ? {
          title: issue.title,
          description: issue.description,
          steps: issue.steps,
          expected: issue.expected,
          actual: issue.actual,
          notes: issue.notes,
          type: issue.type,
          severity: issue.severity,
        }
      : EMPTY,
  );
  const [saving, setSaving] = useState(false);
  const backRef = useRef<HTMLButtonElement>(null);
  const change = (update: Partial<IssueFields>) => setFields((old) => ({ ...old, ...update }));

  useLayoutEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);

  async function act(work: () => Promise<void>) {
    setSaving(true);
    await work().finally(() => setSaving(false));
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void act(() => onSave({ ...fields, title: fields.title.trim() }));
      }}
    >
      <div className="flex items-center justify-between gap-3">
        <Button ref={backRef} type="button" variant="ghost" size="sm" onClick={onClose}>
          <ArrowLeft /> All issues
        </Button>
        <span className="text-sm text-muted-foreground">
          {issue ? SOURCE_LABELS[issue.source] : "New issue"} at{" "}
          <span className="font-mono">{formatTime(atMs)}</span>
        </span>
      </div>
      {issue?.screenshot_path && (
        <ShotImage path={issue.screenshot_path} region={parseRegion(issue.region)} />
      )}
      {issue && onSeek && onSeparate && (
        <Occasions
          issue={issue}
          onSeek={onSeek}
          onSeparate={(sighting) => void act(() => onSeparate(sighting))}
        />
      )}
      {issue && logLinks.length > 0 && (
        <section aria-label="Linked logs" className="space-y-2">
          <h3 className="text-sm font-medium">Linked logs</h3>
          <ul className="space-y-2">
            {logLinks.map((link) => (
              <li key={link.id} className="rounded-md border bg-muted/40 p-2">
                <div className="flex items-start gap-2">
                  <div className="shrink-0">
                    {link.at_ms !== null && onSeekLog ? (
                      <button
                        type="button"
                        onClick={() => onSeekLog(link.at_ms!)}
                        className="cursor-pointer font-mono text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring"
                        aria-label={`Seek to ${formatTime(link.at_ms)}`}
                      >
                        {formatTime(link.at_ms)}
                      </button>
                    ) : (
                      <span className="font-mono text-xs text-muted-foreground">
                        {link.at_ms !== null ? formatTime(link.at_ms) : "out of recording"}
                      </span>
                    )}
                  </div>
                  <pre className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
                    {link.excerpt}
                  </pre>
                  {onUnlinkLog && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7 shrink-0"
                      aria-label="Unlink log excerpt"
                      title="Unlink log excerpt"
                      disabled={saving}
                      onClick={() => void act(() => onUnlinkLog(link))}
                    >
                      <Unlink className="size-3.5" />
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!issue && (
        <p className="rounded-md bg-secondary px-3 py-2 text-sm">
          Drag on the picture to mark the exact spot.
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="issue-title">Title</Label>
        <Input
          id="issue-title"
          required
          maxLength={200}
          value={fields.title}
          onChange={(event) => change({ title: event.target.value })}
        />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Choice
          id="issue-severity"
          label="Severity"
          value={fields.severity}
          options={SEVERITIES}
          onChange={(severity) => change({ severity })}
        />
        <Choice
          id="issue-type"
          label="Type"
          value={fields.type}
          options={ISSUE_TYPES}
          onChange={(type) => change({ type })}
        />
      </div>
      {LONG_FIELDS.map((field) => (
        <div key={field.key} className="space-y-1.5">
          <Label htmlFor={`issue-${field.key}`}>{field.label}</Label>
          <Textarea
            id={`issue-${field.key}`}
            rows={field.rows}
            value={fields[field.key]}
            onChange={(event) => change({ [field.key]: event.target.value })}
          />
        </div>
      ))}
      {exports
        .filter((item) => item.status === "sent" && item.url)
        .map((item) => (
          <a
            key={item.id}
            href={item.url ?? undefined}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-2 text-sm underline underline-offset-4"
          >
            <ExternalLink className="size-4" />
            {item.target === "github" ? "GitHub" : "Linear"} {item.external_ref}
          </a>
        ))}
      <div className="flex gap-2 border-t pt-4">
        <Button type="submit" disabled={saving || fields.title.trim() === ""}>
          {issue ? "Save changes" : "Add issue"}
        </Button>
        {issue && onStatus && (
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={() => void act(() => onStatus(issue.status === "open" ? "dismissed" : "open"))}
          >
            {issue.status === "open" ? "Dismiss" : "Restore"}
          </Button>
        )}
      </div>
    </form>
  );
}

function Choice({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id} className="capitalize">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option} value={option} className="capitalize">
              {option}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
