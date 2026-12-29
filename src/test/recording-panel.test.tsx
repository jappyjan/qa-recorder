import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordingPanel } from "@/components/recorder/recording-panel";
import type { Question } from "@/lib/domain";
import type { RecorderController, RecorderState } from "@/lib/recorder/controller";

const question: Question = {
  id: "question-1",
  session_id: "session-1",
  question: "Is this a defect?",
  candidate: {},
  at_ms: 0,
  region: null,
  screenshot_path: null,
  status: "open",
  answer: "",
  issue_id: null,
  created_at: "2026-01-01T00:00:00Z",
};

function state(overrides: Partial<RecorderState> = {}): RecorderState {
  return {
    phase: "recording",
    sessionId: "session-1",
    screen: null,
    sources: [],
    issues: [],
    questions: [question],
    marks: 0,
    spokenQuestions: false,
    problem: null,
    progress: null,
    voiceAnswers: true,
    readingQuestion: false,
    answerCheck: null,
    ...overrides,
  };
}

function controller(): RecorderController {
  return { position: () => 0, answer: vi.fn() } as unknown as RecorderController;
}

afterEach(cleanup);

describe("QuestionCard voice hints", () => {
  it("shows listening copy when voice answers are available", () => {
    render(<RecordingPanel controller={controller()} state={state()} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Listening for your answer… Say yes, no, or skip.",
    );
  });

  it("does not tell the tester to speak when voice answers are unavailable", () => {
    render(<RecordingPanel controller={controller()} state={state({ voiceAnswers: false })} />);
    const hint = screen.getByRole("status");
    expect(hint).toHaveTextContent("Use the buttons to answer.");
    expect(hint).not.toHaveTextContent(/say your answer|Listening/i);
  });

  it("still shows reading aloud when voice answers are unavailable", () => {
    render(
      <RecordingPanel
        controller={controller()}
        state={state({ voiceAnswers: false, readingQuestion: true })}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Reading the question aloud…");
  });

  it("shows reading, checking and unclear states", () => {
    const view = render(
      <RecordingPanel controller={controller()} state={state({ readingQuestion: true })} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Reading the question aloud…");
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({ answerCheck: { questionId: "question-1", status: "checking" } })}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Checking your answer…");
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({ answerCheck: { questionId: "question-1", status: "unclear" } })}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Didn't catch a yes or no — tap Yes or No.",
    );
  });
});
