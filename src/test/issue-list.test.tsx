import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IssueList } from "@/components/review/issue-list";
import type { FullIssue } from "@/lib/domain";

function issue(id: string, title: string): FullIssue {
  return {
    id,
    session_id: "session",
    title,
    description: "",
    steps: "",
    expected: "",
    actual: "",
    notes: "",
    type: "visual",
    severity: "medium",
    source: "user",
    status: "open",
    merged_into: null,
    confidence: null,
    at_ms: 1000,
    region: null,
    screenshot_path: null,
    quote: "",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    sightings: [],
  };
}

const issues = [issue("a", "Issue A"), issue("b", "Issue B")];
const noop = () => {};

function list(focusId: string | null) {
  return (
    <IssueList
      issues={issues}
      exports={[]}
      picked={new Set()}
      focusId={focusId}
      onPick={noop}
      onSelect={noop}
    />
  );
}

describe("IssueList focus handling", () => {
  it("focuses the matching issue button on mount", () => {
    render(list("b"));
    expect(screen.getByRole("button", { name: /Issue B/ })).toHaveFocus();
  });

  it("moves focus when focusId changes and does not steal it when cleared", () => {
    const { rerender } = render(list("a"));
    expect(screen.getByRole("button", { name: /Issue A/ })).toHaveFocus();

    rerender(list("b"));
    expect(screen.getByRole("button", { name: /Issue B/ })).toHaveFocus();

    const checkbox = screen.getByRole("checkbox", { name: "Select Issue A" });
    checkbox.focus();
    rerender(list(null));
    expect(checkbox).toHaveFocus();
  });
});
