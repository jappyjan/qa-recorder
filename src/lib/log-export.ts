/** Pure excerpt/export formatting shared by the browser UI, link creation and server export. */
import { formatTime } from "./domain";
import { MAX_EXPORT_CHARS, MAX_LINK_EXCERPT_CHARS, type LogViewEvent } from "./log-query";
import { redactText, truncateText } from "./log-redaction";

function compactAttrs(event: Pick<LogViewEvent, "attrs">): string {
  if (!event.attrs) return "";
  try {
    return JSON.stringify(event.attrs);
  } catch {
    return "";
  }
}

function timeLabel(event: Pick<LogViewEvent, "atMs" | "timeStatus">): string {
  if (event.atMs !== null) return formatTime(event.atMs);
  return event.timeStatus === "out_of_recording" ? "out-of-recording" : "unknown time";
}

function withEllipsis(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

/** One-line human excerpt, redacted again defensively and capped (default 2 KB). */
export function formatLogExcerpt(
  event: Pick<LogViewEvent, "atMs" | "timeStatus" | "level" | "source" | "message" | "attrs">,
  maxChars: number = MAX_LINK_EXCERPT_CHARS,
): string {
  const attrs = compactAttrs(event);
  const line = `[${timeLabel(event)}] ${event.level.toUpperCase()} ${event.source}: ${event.message}${attrs ? ` ${attrs}` : ""}`;
  return withEllipsis(redactText(line), Math.max(1, maxChars));
}

export interface ExportEvent {
  eventId: string;
  ts: string;
  receivedAt: string;
  atMs: number | null;
  timeStatus: LogViewEvent["timeStatus"];
  level: LogViewEvent["level"];
  source: LogViewEvent["source"];
  message: string;
  attrs?: LogViewEvent["attrs"];
}

export function exportEventShape(event: LogViewEvent): ExportEvent {
  const root: ExportEvent = {
    eventId: event.eventId,
    ts: event.ts,
    receivedAt: event.receivedAt,
    atMs: event.atMs,
    timeStatus: event.timeStatus,
    level: event.level,
    source: event.source,
    message: event.message,
  };
  if (event.attrs) root.attrs = event.attrs;
  return root;
}

/** Formats a single event for the requested export format (without trailing newline). */
export function formatExportEvent(event: LogViewEvent, format: "ndjson" | "text"): string {
  if (format === "ndjson") return JSON.stringify(exportEventShape(event));
  return formatLogExcerpt(event, 8000);
}

/**
 * Formats events within a character cap. Returns the last events formatted and
 * whether the cap cut the export short.
 */
export function formatLogsExportBounded(
  events: LogViewEvent[],
  format: "ndjson" | "text",
  maxChars: number = MAX_EXPORT_CHARS,
): { content: string; count: number; truncated: boolean } {
  let content = "";
  let count = 0;
  let truncated = false;
  const cap = Math.max(1, maxChars);
  for (const event of events) {
    const line = `${formatExportEvent(event, format)}\n`;
    if (content.length + line.length > cap) {
      if (count === 0) {
        content = truncateText(line, cap);
        count = 1;
      }
      truncated = true;
      break;
    }
    content += line;
    count += 1;
  }
  return { content, count, truncated };
}

export function exportFilename(sessionId: string, format: "ndjson" | "text"): string {
  const suffix = format === "ndjson" ? "ndjson" : "txt";
  return `snag-logs-${sessionId.slice(0, 8)}.${suffix}`;
}
