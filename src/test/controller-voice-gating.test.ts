import { beforeEach, describe, expect, it, vi } from "vitest";

interface Hooks {
  onVoiceUnclear?: (questionId: string) => void;
  onVoiceAnswered?: (answer: {
    questionId: string;
    verdict: "yes" | "no" | "skipped";
    revised: boolean;
  }) => void;
  onVoiceAlreadyAnswered?: (questionId: string) => void;
}

const mocks = vi.hoisted(() => ({
  add: vi.fn(async (..._args: unknown[]) => undefined),
  onProblem: null as null | ((problem: unknown) => void),
  hooks: null as null | {
    onVoiceUnclear?: (questionId: string) => void;
    onVoiceAnswered?: (answer: {
      questionId: string;
      verdict: "yes" | "no" | "skipped";
      revised: boolean;
    }) => void;
    onVoiceAlreadyAnswered?: (questionId: string) => void;
  },
}));

vi.mock("@/lib/recorder/ai-pipeline", () => ({
  AiPipeline: class {
    add = mocks.add;
    finish = vi.fn(async () => undefined);
    constructor(_onDone: () => void, onProblem: (problem: unknown) => void, hooks: Hooks) {
      mocks.onProblem = onProblem;
      mocks.hooks = hooks;
    }
  },
  finishWaitingJobs: vi.fn(),
}));

vi.mock("@/lib/ai.functions", () => ({
  answerQuestion: vi.fn(async () => undefined),
  speakQuestion: vi.fn(),
  summarise: vi.fn(),
}));

vi.mock("@/lib/session.functions", () => ({
  addMarker: vi.fn(),
  createSession: vi.fn(),
  getLiveState: vi.fn(async () => ({ issues: [], questions: [] })),
  setSessionStatus: vi.fn(),
}));

vi.mock("@/lib/recorder/speech", () => ({
  SpeechDetector: class {},
  toWav: vi.fn(() => new Blob(["wav"])),
}));

vi.mock("@/lib/recorder/local-store", () => ({
  savePiece: vi.fn(),
  saveRecording: vi.fn(),
  enqueueOutbox: vi.fn(async () => undefined),
  pendingAnsweredQuestionIds: vi.fn(async () => new Set<string>()),
}));

vi.mock("@/lib/recorder/finalise", () => ({
  finaliseRecording: vi.fn(),
}));

import {
  RecorderController,
  VOICE_CORRECTION_WINDOW_MS,
  type RecorderState,
} from "@/lib/recorder/controller";
import type { Question } from "@/lib/domain";
import { getLiveState } from "@/lib/session.functions";

interface Internals {
  state: RecorderState;
  language: string | null;
  detector: unknown;
  sources: Map<string, { info: { on: boolean } }>;
  voiceReady(): boolean;
  heard(clip: { samples: Float32Array; startedAgoMs: number; endedAgoMs: number }): Promise<void>;
  refresh(): Promise<void>;
}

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

function setup(language: string | null, voiceOn: boolean, detector: unknown = {}) {
  const controller = new RecorderController(() => undefined);
  const internals = controller as unknown as Internals;
  internals.language = language;
  internals.detector = detector;
  internals.sources = new Map([["voice", { info: { on: voiceOn } }]]);
  internals.state = {
    ...controller.getState(),
    phase: "recording",
    sessionId: "session-1",
    questions: [question],
    voiceAnswers: internals.voiceReady(),
  };
  return { controller, internals };
}

async function heardJob(
  language: string | null,
  voiceOn: boolean,
  detector?: unknown,
  state: Partial<RecorderState> = {},
) {
  const { controller, internals } = setup(language, voiceOn, detector);
  internals.state = { ...internals.state, ...state };
  await internals.heard({ samples: new Float32Array(0), startedAgoMs: 100, endedAgoMs: 0 });
  const job = mocks.add.mock.calls.at(-1)?.[0] as
    { answerQuestionId?: string; reviseQuestionId?: string; kind: string } | undefined;
  return { controller, job };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.onProblem = null;
  mocks.hooks = null;
});

describe("voice answer gating in the recorder controller", () => {
  it("only allows voice answers for English with an active, transcribable voice source", () => {
    expect(setup("en", true).internals.voiceReady()).toBe(true);
    expect(setup("en", false).internals.voiceReady()).toBe(false);
    expect(setup("fr", true).internals.voiceReady()).toBe(false);
    expect(setup("de", true).internals.voiceReady()).toBe(false);
    expect(setup("other", true).internals.voiceReady()).toBe(false);
    expect(setup("en", true, null).internals.voiceReady()).toBe(false);
  });

  it("snapshots the open question for an English voice clip", async () => {
    const { controller, job } = await heardJob("en", true);

    expect(job).toMatchObject({ kind: "speech", answerQuestionId: "question-1" });
    expect(controller.getState().answerCheck).toEqual({
      questionId: "question-1",
      status: "checking",
    });
  });

  it.each(["fr", "de", "other"])(
    "does not attach %s voice clips to the open question",
    async (language) => {
      const { controller, job } = await heardJob(language, true);

      expect(job?.kind).toBe("speech");
      expect(job?.answerQuestionId).toBeUndefined();
      expect(controller.getState().answerCheck).toBeNull();
    },
  );

  it("does not attach clips when the voice source is off or the detector is missing", async () => {
    expect((await heardJob("en", false)).job?.answerQuestionId).toBeUndefined();
    expect((await heardJob("en", true, null)).job?.answerQuestionId).toBeUndefined();
  });

  it("clears a stuck checking state when the pipeline reports a problem", async () => {
    const { controller, internals } = setup("en", true);
    await internals.heard({ samples: new Float32Array(0), startedAgoMs: 100, endedAgoMs: 0 });
    expect(controller.getState().answerCheck?.status).toBe("checking");

    mocks.onProblem?.("failed");

    expect(controller.getState().problem).toBe("failed");
    expect(controller.getState().answerCheck).toBeNull();
  });

  it("marks the question unclear only through the pipeline hook", () => {
    const { controller } = setup("en", true);

    mocks.hooks?.onVoiceUnclear?.("question-1");

    expect(controller.getState().answerCheck).toEqual({
      questionId: "question-1",
      status: "unclear",
    });
  });

  it("snapshots the recent voice answer for corrections within the window", async () => {
    const { job } = await heardJob("en", true, undefined, {
      lastVoiceAnswer: { questionId: "question-old", verdict: "yes", at: Date.now() - 1000 },
    });

    expect(job).toMatchObject({
      answerQuestionId: "question-1",
      reviseQuestionId: "question-old",
    });
  });

  it("omits the recent voice answer after the correction window", async () => {
    const { job } = await heardJob("en", true, undefined, {
      lastVoiceAnswer: {
        questionId: "question-old",
        verdict: "yes",
        at: Date.now() - VOICE_CORRECTION_WINDOW_MS - 1000,
      },
    });

    expect(job?.reviseQuestionId).toBeUndefined();
  });

  it("does not target corrections when the recent answer is for the still-open question", async () => {
    const { job } = await heardJob("en", true, undefined, {
      lastVoiceAnswer: { questionId: "question-1", verdict: "yes", at: Date.now() },
    });

    expect(job?.reviseQuestionId).toBeUndefined();
  });

  it("does not target corrections without usable voice answers", async () => {
    const lastVoiceAnswer = { questionId: "question-old", verdict: "yes" as const, at: Date.now() };
    expect((await heardJob("fr", true, undefined, { lastVoiceAnswer })).job).not.toHaveProperty(
      "reviseQuestionId",
    );
    expect((await heardJob("en", false, undefined, { lastVoiceAnswer })).job).not.toHaveProperty(
      "reviseQuestionId",
    );
  });

  it("updates lastVoiceAnswer from the pipeline answered hook", () => {
    const { controller } = setup("en", true);

    mocks.hooks?.onVoiceAnswered?.({
      questionId: "question-old",
      verdict: "no",
      revised: true,
    });

    expect(controller.getState().lastVoiceAnswer).toEqual({
      questionId: "question-old",
      verdict: "no",
      at: expect.any(Number),
      revised: true,
    });
  });

  it("clears lastVoiceAnswer when the user answers that same question with a button", async () => {
    const { controller, internals } = setup("en", true);
    internals.state = {
      ...internals.state,
      lastVoiceAnswer: { questionId: "question-1", verdict: "yes", at: Date.now() },
    };

    await controller.answer("question-1", "no");

    expect(controller.getState().lastVoiceAnswer).toBeNull();
  });

  it("keeps the last voice answer when a button answers a different question", async () => {
    const { controller, internals } = setup("en", true);
    const lastVoiceAnswer = { questionId: "question-old", verdict: "yes" as const, at: Date.now() };
    internals.state = { ...internals.state, lastVoiceAnswer };

    await controller.answer("question-1", "no");

    expect(controller.getState().lastVoiceAnswer).toEqual(lastVoiceAnswer);
  });

  it("clears stale lastVoiceAnswer when refresh shows that question open again", async () => {
    const { controller, internals } = setup("en", true);
    internals.state = {
      ...internals.state,
      lastVoiceAnswer: { questionId: "question-1", verdict: "yes", at: Date.now() },
    };
    vi.mocked(getLiveState).mockResolvedValueOnce({ issues: [], questions: [question] });

    await internals.refresh();

    expect(controller.getState().lastVoiceAnswer).toBeNull();
  });

  it("clears lastVoiceAnswer and checking state when the pipeline says already answered", () => {
    const { controller, internals } = setup("en", true);
    internals.state = {
      ...internals.state,
      lastVoiceAnswer: { questionId: "question-old", verdict: "yes", at: Date.now() },
      answerCheck: { questionId: "question-old", status: "checking" },
    };

    mocks.hooks?.onVoiceAlreadyAnswered?.("question-old");

    expect(controller.getState().lastVoiceAnswer).toBeNull();
    expect(controller.getState().answerCheck).toBeNull();
  });

  it("ignores pipeline voice hooks after release or while saving", () => {
    const { controller, internals } = setup("en", true);
    internals.state = { ...internals.state, phase: "saving" };

    mocks.hooks?.onVoiceAnswered?.({
      questionId: "question-old",
      verdict: "no",
      revised: true,
    });
    mocks.hooks?.onVoiceAlreadyAnswered?.("question-1");

    expect(controller.getState().lastVoiceAnswer).toBeNull();
  });
});
