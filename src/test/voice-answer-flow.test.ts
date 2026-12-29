import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkMoment, transcribeSpeech, voiceAnswerQuestion } from "@/lib/ai.functions";
import { runWaitingJobs } from "@/lib/recorder/ai-pipeline";
import type { AiJob } from "@/lib/recorder/local-store";
import { countJobs, deleteJob, listJobs, saveJob } from "@/lib/recorder/local-store";

vi.mock("@/lib/ai.functions", () => ({
  checkMoment: vi.fn(),
  transcribeSpeech: vi.fn(),
  voiceAnswerQuestion: vi.fn(),
}));

vi.mock("@/lib/recorder/local-store", () => ({
  countJobs: vi.fn(),
  deleteJob: vi.fn(),
  listJobs: vi.fn(),
  saveJob: vi.fn(),
  LEASE_HEARTBEAT_MS: 5000,
  LEASE_TTL_MS: 15000,
  claimLockLease: vi.fn(async () => true),
  getLockLease: vi.fn(async () => undefined),
  refreshLockLease: vi.fn(async () => true),
  releaseLockLease: vi.fn(async () => undefined),
  takeRecordingLease: vi.fn(async () => undefined),
  refreshRecordingLease: vi.fn(async () => true),
  releaseRecordingLease: vi.fn(async () => undefined),
}));

type SpeechOverrides = Omit<Partial<Extract<AiJob, { kind: "speech" }>>, "answerQuestionId"> & {
  answerQuestionId?: string | null;
};

function speechJob(overrides: SpeechOverrides = {}): Extract<AiJob, { kind: "speech" }> {
  const { answerQuestionId = "question-1", ...rest } = overrides;
  return {
    id: 7,
    sessionId: "session-1",
    kind: "speech",
    startMs: 1000,
    endMs: 2000,
    audio: new Blob(["wav"]),
    full: null,
    transcribed: false,
    ...(answerQuestionId ? { answerQuestionId } : {}),
    ...rest,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(transcribeSpeech).mockResolvedValue({ ok: true, text: "yes" });
  vi.mocked(checkMoment).mockResolvedValue({ ok: true });
  vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "answered", verdict: "yes" });
  vi.mocked(countJobs).mockResolvedValue(0);
});

describe("voice answers in the AI pipeline", () => {
  it.each([
    ["yes, it's a defect", "yes"],
    ["no, that's expected", "no"],
    ["skip this one", "skipped"],
  ] as const)("settles %j without analysing the moment again", async (text, verdict) => {
    vi.mocked(listJobs).mockResolvedValue([speechJob()]);
    vi.mocked(transcribeSpeech).mockResolvedValue({ ok: true, text });
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "answered", verdict });
    const onVoiceAnswered = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, { onVoiceAnswered });

    expect(result).toEqual({ left: 0, problem: null });
    expect(voiceAnswerQuestion).toHaveBeenCalledTimes(1);
    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-1", verdict },
    });
    expect(onVoiceAnswered).toHaveBeenCalledWith({
      questionId: "question-1",
      verdict,
      revised: false,
    });
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("reports a revised answer from the server hook", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob({ transcribed: true, text: "no wait, no" })]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "revised", verdict: "no" });
    const onVoiceAnswered = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, { onVoiceAnswered });

    expect(result).toEqual({ left: 0, problem: null });
    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-1", verdict: "no" },
    });
    expect(onVoiceAnswered).toHaveBeenCalledWith({
      questionId: "question-1",
      verdict: "no",
      revised: true,
    });
    expect(checkMoment).not.toHaveBeenCalled();
  });

  it("treats an unchanged answer as a normal voice answer", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob({ transcribed: true, text: "yes" })]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "unchanged", verdict: "yes" });
    const onVoiceAnswered = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, { onVoiceAnswered });

    expect(result).toEqual({ left: 0, problem: null });
    expect(onVoiceAnswered).toHaveBeenCalledWith({
      questionId: "question-1",
      verdict: "yes",
      revised: false,
    });
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("does not hook as answered or re-check when the question was answered elsewhere", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob({ transcribed: true, text: "yes" })]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({
      outcome: "already-answered",
      verdict: "yes",
    });
    const onVoiceAnswered = vi.fn();
    const onVoiceAlreadyAnswered = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, {
      onVoiceAnswered,
      onVoiceAlreadyAnswered,
    });

    expect(result).toEqual({ left: 0, problem: null });
    expect(onVoiceAnswered).not.toHaveBeenCalled();
    expect(onVoiceAlreadyAnswered).toHaveBeenCalledWith("question-1");
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("aims a multi-attempt self-correction at the open question when another is open", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({
        transcribed: true,
        text: "yes, actually no, it's expected",
        answerQuestionId: "question-new",
        reviseQuestionId: "question-old",
      }),
    ]);

    await runWaitingJobs("session-1");

    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-new", verdict: "no" },
    });
  });

  it("aims an explicit correction at the recent voice answer while a new question is open", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({
        transcribed: true,
        text: "no, I meant no",
        answerQuestionId: "question-new",
        reviseQuestionId: "question-old",
      }),
    ]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "revised", verdict: "no" });

    await runWaitingJobs("session-1");

    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-old", verdict: "no" },
    });
  });

  it("aims a multi-attempt self-correction at the recent answer when no question is open", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({
        transcribed: true,
        text: "no wait, no",
        answerQuestionId: null,
        reviseQuestionId: "question-old",
      }),
    ]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "revised", verdict: "no" });

    await runWaitingJobs("session-1");

    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-old", verdict: "no" },
    });
  });

  it("aims a plain answer at the open question rather than the old one", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({
        transcribed: true,
        text: "yes",
        answerQuestionId: "question-new",
        reviseQuestionId: "question-old",
      }),
    ]);

    await runWaitingJobs("session-1");

    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-new", verdict: "yes" },
    });
  });

  it("uses the recent question when it is the only target", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({
        transcribed: true,
        text: "no",
        answerQuestionId: null,
        reviseQuestionId: "question-old",
      }),
    ]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "revised", verdict: "no" });

    await runWaitingJobs("session-1");

    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-old", verdict: "no" },
    });
  });

  it("keeps the normal checks for ambiguous speech and reports it as unclear", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob()]);
    vi.mocked(transcribeSpeech).mockResolvedValue({
      ok: true,
      text: "I clicked the yes button and nothing happened",
    });
    const onVoiceUnclear = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, { onVoiceUnclear });

    expect(result).toEqual({ left: 0, problem: null });
    expect(voiceAnswerQuestion).not.toHaveBeenCalled();
    expect(checkMoment).toHaveBeenCalledTimes(1);
    expect(onVoiceUnclear).toHaveBeenCalledWith("question-1");
    expect(vi.mocked(checkMoment).mock.invocationCallOrder[0]).toBeLessThan(
      onVoiceUnclear.mock.invocationCallOrder[0]!,
    );
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("does not report unclear before a failing fallback check succeeds", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob()]);
    vi.mocked(transcribeSpeech).mockResolvedValue({
      ok: true,
      text: "Maybe the yes button is broken",
    });
    vi.mocked(checkMoment).mockResolvedValue({ ok: false, problem: "failed" });
    const onVoiceUnclear = vi.fn();
    vi.mocked(countJobs).mockResolvedValue(1);

    const result = await runWaitingJobs("session-1", undefined, { onVoiceUnclear });

    expect(result).toEqual({ left: 1, problem: "failed" });
    expect(checkMoment).toHaveBeenCalledTimes(1);
    expect(onVoiceUnclear).not.toHaveBeenCalled();
    expect(saveJob).toHaveBeenCalled();
  });

  it("keeps the old check path for a legacy transcribed job without saved text", async () => {
    const legacy = speechJob({
      transcribed: true,
      answerQuestionId: null,
      reviseQuestionId: "question-old",
    });
    expect("text" in legacy).toBe(false);
    vi.mocked(listJobs).mockResolvedValue([legacy]);

    const result = await runWaitingJobs("session-1");

    expect(result).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).not.toHaveBeenCalled();
    expect(voiceAnswerQuestion).not.toHaveBeenCalled();
    expect(checkMoment).toHaveBeenCalledTimes(1);
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("reports an empty transcript as unclear and does not call the AI check", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob()]);
    vi.mocked(transcribeSpeech).mockResolvedValue({ ok: true, text: "" });
    const onVoiceUnclear = vi.fn();

    const result = await runWaitingJobs("session-1", undefined, { onVoiceUnclear });

    expect(result).toEqual({ left: 0, problem: null });
    expect(onVoiceUnclear).toHaveBeenCalledWith("question-1");
    expect(voiceAnswerQuestion).not.toHaveBeenCalled();
    expect(checkMoment).not.toHaveBeenCalled();
  });

  it("keeps the transcript and retries only the voice answer when saving it fails", async () => {
    const job = speechJob();
    vi.mocked(listJobs).mockResolvedValue([job]);
    vi.mocked(countJobs).mockResolvedValue(1);
    let saved: AiJob | undefined;
    vi.mocked(saveJob).mockImplementation(async (value) => {
      saved = value;
      return value;
    });
    vi.mocked(voiceAnswerQuestion)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ outcome: "unchanged", verdict: "yes" });

    const first = await runWaitingJobs("session-1");

    expect(first).toEqual({ left: 1, problem: "failed" });
    expect(saved).toMatchObject({ transcribed: true, text: "yes", answerQuestionId: "question-1" });
    expect(checkMoment).not.toHaveBeenCalled();

    vi.mocked(listJobs).mockResolvedValue([saved!]);
    vi.mocked(countJobs).mockResolvedValue(0);
    const second = await runWaitingJobs("session-1");

    expect(second).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).toHaveBeenCalledTimes(1);
    expect(voiceAnswerQuestion).toHaveBeenCalledTimes(2);
    expect(voiceAnswerQuestion).toHaveBeenLastCalledWith({
      data: { questionId: "question-1", verdict: "yes" },
    });
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("does not process a later correction until an earlier failed voice answer succeeds", async () => {
    const first = speechJob({ id: 1 });
    const second = speechJob({ id: 2, transcribed: true, text: "no, wait, no" });
    vi.mocked(listJobs).mockResolvedValue([first, second]);
    vi.mocked(countJobs).mockResolvedValue(2);
    let savedFirst: AiJob | undefined;
    vi.mocked(saveJob).mockImplementation(async (value) => {
      if (value.id === 1) savedFirst = value;
      return value;
    });
    vi.mocked(voiceAnswerQuestion).mockRejectedValueOnce(new Error("offline"));

    const blocked = await runWaitingJobs("session-1");

    expect(blocked).toEqual({ left: 2, problem: "failed" });
    expect(voiceAnswerQuestion).toHaveBeenCalledTimes(1);
    expect(voiceAnswerQuestion).toHaveBeenLastCalledWith({
      data: { questionId: "question-1", verdict: "yes" },
    });
    expect(savedFirst).toMatchObject({ id: 1, transcribed: true, text: "yes" });
    expect(deleteJob).not.toHaveBeenCalled();

    vi.mocked(listJobs).mockResolvedValue([savedFirst!, second]);
    vi.mocked(countJobs).mockResolvedValue(0);
    vi.mocked(voiceAnswerQuestion)
      .mockResolvedValueOnce({ outcome: "answered", verdict: "yes" })
      .mockResolvedValueOnce({ outcome: "revised", verdict: "no" });

    const done = await runWaitingJobs("session-1");

    expect(done).toEqual({ left: 0, problem: null });
    expect(vi.mocked(voiceAnswerQuestion).mock.calls.map((call) => call[0]?.data)).toEqual([
      { questionId: "question-1", verdict: "yes" },
      { questionId: "question-1", verdict: "yes" },
      { questionId: "question-1", verdict: "no" },
    ]);
    expect(voiceAnswerQuestion).toHaveBeenLastCalledWith({
      data: { questionId: "question-1", verdict: "no" },
    });
    expect(deleteJob).toHaveBeenCalledWith(1);
    expect(deleteJob).toHaveBeenCalledWith(2);
    expect(checkMoment).not.toHaveBeenCalled();
  });

  it("does not transcribe again for an already transcribed voice answer", async () => {
    vi.mocked(listJobs).mockResolvedValue([
      speechJob({ transcribed: true, text: "Nope.", reviseQuestionId: "question-old" }),
    ]);
    vi.mocked(voiceAnswerQuestion).mockResolvedValue({ outcome: "revised", verdict: "no" });

    const result = await runWaitingJobs("session-1");

    expect(result).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).not.toHaveBeenCalled();
    expect(voiceAnswerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-1", verdict: "no" },
    });
    expect(checkMoment).not.toHaveBeenCalled();
  });
});
