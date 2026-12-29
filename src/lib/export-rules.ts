import type { IssueExport } from "./domain";

const IN_PROGRESS_MS = 2 * 60_000;

/** What to do when an issue already has a send on record. */
export function decideResend(
  existing: Pick<IssueExport, "status" | "attempted_at">,
  now: number,
): "already-sent" | "in-progress" | "check-then-retry" {
  if (existing.status === "sent") return "already-sent";
  if (existing.status === "sending" && now - Date.parse(existing.attempted_at) < IN_PROGRESS_MS) {
    return "in-progress";
  }
  return "check-then-retry";
}

/** GitHub `owner/repo` or a Linear team id; never `.` or `..` path segments. */
export function validTrackerDestination(value: string): boolean {
  if (!/^[\w.-]+(\/[\w.-]+)?$/.test(value)) return false;
  return !value.split("/").some((part) => part === "." || part === "..");
}
