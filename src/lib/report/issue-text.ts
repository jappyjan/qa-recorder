import { SOURCE_LABELS, formatTime, type FullIssue, type Session } from "../domain";

export function sessionLink(origin: string, sessionId: string, atMs: number): string {
  return `${origin}/sessions/${sessionId}?t=${atMs}`;
}

const capital = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export interface Occasion {
  id: string;
  source: string;
  atMs: number;
  text: string;
}

function occasion(
  item: { id: string; source: string; at_ms: number; quote: string },
  note: string,
): Occasion {
  const text = item.quote ? `“${item.quote}”` : note;
  return { id: item.id, source: item.source, atMs: item.at_ms, text };
}

/** Every time the issue was said, seen or added, in the order of the recording. */
export function occasions(issue: FullIssue): Occasion[] {
  return [
    occasion(issue, ""),
    ...issue.sightings.map((sighting) => occasion(sighting, sighting.note)),
  ].sort((a, b) => a.atMs - b.atMs);
}

/** All the ways an issue was noticed, such as said by the tester and spotted by the AI. */
export function issueSources(issue: FullIssue): string[] {
  return [...new Set(occasions(issue).map((item) => item.source))];
}

const OCCASION_LABELS: Record<string, string> = {
  speech: "You said",
  picture: "AI spotted it",
  user: "Added by you",
};

export function occasionLabel(source: string): string {
  return OCCASION_LABELS[source] ?? "Seen";
}

function occasionLine(item: Occasion, time: string): string {
  const text = item.text.replace(/\s*\n\s*/g, ". ");
  return `- ${time} ${occasionLabel(item.source)}${text ? `: ${text}` : ""}`;
}

/** The filled-in parts of an issue, in reading order. */
export function issueSections(
  issue: FullIssue,
  time: (atMs: number) => string = formatTime,
): { heading: string | null; text: string }[] {
  const seen = occasions(issue);
  const worthListing = seen.length > 1 || seen.some((item) => item.text);
  return [
    { heading: null, text: issue.description },
    { heading: "Steps", text: issue.steps },
    { heading: "Expected", text: issue.expected },
    { heading: "Actual", text: issue.actual },
    { heading: "Notes", text: issue.notes },
    {
      heading: "In the recording",
      text: worthListing ? seen.map((item) => occasionLine(item, time(item.atMs))).join("\n") : "",
    },
  ].filter((section) => section.text.trim() !== "");
}

export function issueFacts(issue: FullIssue): string {
  return [
    capital(issue.severity),
    capital(issue.type),
    formatTime(issue.at_ms),
    ...issueSources(issue).map((source) => SOURCE_LABELS[source] ?? ""),
  ]
    .filter(Boolean)
    .join(" · ");
}

function linkedTime(origin: string, sessionId: string) {
  return (atMs: number) => `[${formatTime(atMs)}](${sessionLink(origin, sessionId, atMs)})`;
}

/** The text sent to GitHub and Linear. */
export function trackerBody(issue: FullIssue, sessionTitle: string, origin: string): string {
  const time = linkedTime(origin, issue.session_id);
  const sections = issueSections(issue, time).map((section) =>
    section.heading ? `### ${section.heading}\n${section.text}` : section.text,
  );
  return [
    ...sections,
    "---",
    `**Severity:** ${issue.severity} · **Type:** ${issue.type}`,
    `Recorded in “${sessionTitle}” at ${time(issue.at_ms)} (private recording)`,
  ].join("\n\n");
}

export function markdownReport(session: Session, issues: FullIssue[], origin: string): string {
  const time = linkedTime(origin, session.id);
  const head = [
    `# ${session.title}`,
    `${new Date(session.created_at).toLocaleString()} · ${formatTime(session.duration_ms)} · ${issues.length} ${issues.length === 1 ? "issue" : "issues"}`,
    session.brief && `**Tested:** ${session.brief}`,
    session.summary && `## Summary\n\n${session.summary}`,
    "## Issues",
  ].filter(Boolean);
  const body = issues.map((issue, index) =>
    [
      `### ${index + 1}. ${issue.title}`,
      `${issueFacts(issue)} · [Watch](${sessionLink(origin, session.id, issue.at_ms)})`,
      ...issueSections(issue, time).map((section) =>
        section.heading ? `**${section.heading}**\n\n${section.text}` : section.text,
      ),
    ].join("\n\n"),
  );
  return `${[...head, ...(body.length > 0 ? body : ["No open issues."])].join("\n\n")}\n`;
}
