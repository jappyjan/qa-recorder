import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordingPanel } from "@/components/recorder/recording-panel";
import type { Question } from "@/lib/domain";
import {
  VOICE_CORRECTION_WINDOW_MS,
  type RecorderController,
  type RecorderState,
} from "@/lib/recorder/controller";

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
  answered_by: "user",
  issue_created: false,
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
    storageError: null,
    storageKind: null,
    backupWarning: null,
    voiceAnswers: true,
    readingQuestion: false,
    answerCheck: null,
    lastVoiceAnswer: null,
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

  it("shows the recent voice answer and how to change it", () => {
    const view = render(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-1",
            verdict: "yes",
            at: Date.now(),
          },
        })}
      />,
    );
    expect(screen.getByText("Answered yes by voice. Say “no” to change it.")).toBeInTheDocument();
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-1",
            verdict: "no",
            at: Date.now(),
            revised: true,
          },
        })}
      />,
    );
    expect(screen.getByText("Answer changed to no. Say “yes” to change it.")).toBeInTheDocument();
  });

  it("asks for an explicit correction when another question is open", () => {
    const view = render(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-old",
            verdict: "yes",
            at: Date.now(),
          },
        })}
      />,
    );
    expect(
      screen.getByText("Answered yes by voice. Say “I meant no” to change it."),
    ).toBeInTheDocument();
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-old",
            verdict: "skipped",
            at: Date.now(),
          },
        })}
      />,
    );
    expect(
      screen.getByText("Skipped by voice. Say “I meant yes” or “I meant no” to change it."),
    ).toBeInTheDocument();
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-old",
            verdict: "no",
            at: Date.now(),
            revised: true,
          },
        })}
      />,
    );
    expect(
      screen.getByText("Answer changed to no. Say “I meant yes” to change it."),
    ).toBeInTheDocument();
  });

  it("hides the voice answer note when paused or voice answers are unavailable", () => {
    const lastVoiceAnswer = {
      questionId: "question-1",
      verdict: "yes" as const,
      at: Date.now(),
    };
    const view = render(
      <RecordingPanel
        controller={controller()}
        state={state({ lastVoiceAnswer, phase: "paused" })}
      />,
    );
    expect(screen.queryByText(/Answered yes by voice/)).not.toBeInTheDocument();
    view.rerender(
      <RecordingPanel
        controller={controller()}
        state={state({ lastVoiceAnswer, voiceAnswers: false })}
      />,
    );
    expect(screen.queryByText(/Answered yes by voice/)).not.toBeInTheDocument();
  });

  it("hides an expired voice answer note", () => {
    render(
      <RecordingPanel
        controller={controller()}
        state={state({
          lastVoiceAnswer: {
            questionId: "question-1",
            verdict: "yes",
            at: Date.now() - 60_000,
          },
        })}
      />,
    );
    expect(screen.queryByText(/Answered yes by voice/)).not.toBeInTheDocument();
  });

  it("hides the voice answer note at the 20-second boundary with a timer", () => {
    vi.useFakeTimers();
    try {
      render(
        <RecordingPanel
          controller={controller()}
          state={state({
            lastVoiceAnswer: {
              questionId: "question-1",
              verdict: "yes",
              at: Date.now(),
            },
          })}
        />,
      );
      expect(screen.getByText("Answered yes by voice. Say “no” to change it.")).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(VOICE_CORRECTION_WINDOW_MS + 2);
      });
      expect(screen.queryByText(/Answered yes by voice/)).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
