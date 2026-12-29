import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  add: vi.fn(async (..._args: unknown[]) => undefined),
  onProblem: null as null | ((problem: unknown) => void),
  hooks: null as null | { onVoiceUnclear?: (questionId: string) => void },
}));

vi.mock("@/lib/recorder/ai-pipeline", () => ({
  AiPipeline: class {
    add = mocks.add;
    finish = vi.fn(async () => undefined);
    constructor(
      _onDone: () => void,
      onProblem: (problem: unknown) => void,
      hooks: { onVoiceUnclear?: (questionId: string) => void },
    ) {
      mocks.onProblem = onProblem;
      mocks.hooks = hooks;
    }
  },
  finishWaitingJobs: vi.fn(),
}));

vi.mock("@/lib/ai.functions", () => ({
  answerQuestion: vi.fn(),
  speakQuestion: vi.fn(),
  summarise: vi.fn(),
}));

vi.mock("@/lib/session.functions", () => ({
  addMarker: vi.fn(),
  createSession: vi.fn(),
  getLiveState: vi.fn(),
  setSessionStatus: vi.fn(),
}));

vi.mock("@/lib/recorder/speech", () => ({
  SpeechDetector: class {},
  toWav: vi.fn(() => new Blob(["wav"])),
}));

vi.mock("@/lib/recorder/local-store", () => ({
  savePiece: vi.fn(),
  saveRecording: vi.fn(),
}));

vi.mock("@/lib/recorder/finalise", () => ({
  finaliseRecording: vi.fn(),
}));

import { RecorderController, type RecorderState } from "@/lib/recorder/controller";
import type { Question } from "@/lib/domain";

interface Internals {
  state: RecorderState;
  language: string | null;
  detector: unknown;
  sources: Map<string, { info: { on: boolean } }>;
  voiceReady(): boolean;
  heard(clip: { samples: Float32Array; startedAgoMs: number; endedAgoMs: number }): Promise<void>;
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

async function heardJob(language: string | null, voiceOn: boolean, detector?: unknown) {
  const { controller, internals } = setup(language, voiceOn, detector);
  await internals.heard({ samples: new Float32Array(0), startedAgoMs: 100, endedAgoMs: 0 });
  const job = mocks.add.mock.calls.at(-1)?.[0] as
    { answerQuestionId?: string; kind: string } | undefined;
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
});
