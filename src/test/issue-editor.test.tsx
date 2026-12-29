import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { IssueEditor } from "@/components/review/issue-editor";

describe("IssueEditor focus handling", () => {
  it("focuses All issues on mount without focusing the title input", () => {
    render(
      <IssueEditor
        issue={null}
        atMs={1000}
        exports={[]}
        onSave={async () => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /All issues/ })).toHaveFocus();
    expect(screen.getByLabelText("Title")).not.toHaveFocus();
  });
});
