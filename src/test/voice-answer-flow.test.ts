import { beforeEach, describe, expect, it, vi } from "vitest";
import { answerQuestion, checkMoment, transcribeSpeech } from "@/lib/ai.functions";
import { runWaitingJobs } from "@/lib/recorder/ai-pipeline";
import type { AiJob } from "@/lib/recorder/local-store";
import { countJobs, deleteJob, listJobs, saveJob } from "@/lib/recorder/local-store";

vi.mock("@/lib/ai.functions", () => ({
  answerQuestion: vi.fn(),
  checkMoment: vi.fn(),
  transcribeSpeech: vi.fn(),
}));

vi.mock("@/lib/recorder/local-store", () => ({
  countJobs: vi.fn(),
  deleteJob: vi.fn(),
  listJobs: vi.fn(),
  saveJob: vi.fn(),
}));

function speechJob(overrides: Partial<Extract<AiJob, { kind: "speech" }>> = {}) {
  return {
    id: 7,
    sessionId: "session-1",
    kind: "speech" as const,
    startMs: 1000,
    endMs: 2000,
    audio: new Blob(["wav"]),
    full: null,
    transcribed: false,
    answerQuestionId: "question-1",
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(transcribeSpeech).mockResolvedValue({ ok: true, text: "yes" });
  vi.mocked(checkMoment).mockResolvedValue({ ok: true });
  vi.mocked(answerQuestion).mockResolvedValue(undefined);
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

    const result = await runWaitingJobs("session-1");

    expect(result).toEqual({ left: 0, problem: null });
    expect(answerQuestion).toHaveBeenCalledTimes(1);
    expect(answerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-1", verdict },
    });
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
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
    expect(answerQuestion).not.toHaveBeenCalled();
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
    const legacy = speechJob({ transcribed: true });
    expect("text" in legacy).toBe(false);
    vi.mocked(listJobs).mockResolvedValue([legacy]);

    const result = await runWaitingJobs("session-1");

    expect(result).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).not.toHaveBeenCalled();
    expect(answerQuestion).not.toHaveBeenCalled();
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
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(checkMoment).not.toHaveBeenCalled();
  });

  it("keeps the transcript and retries only the voice answer when saving it fails", async () => {
    const job = speechJob();
    vi.mocked(listJobs).mockResolvedValue([job]);
    vi.mocked(countJobs).mockResolvedValue(1);
    let saved: AiJob | undefined;
    vi.mocked(saveJob).mockImplementation(async (value) => {
      saved = value;
      return 1;
    });
    vi.mocked(answerQuestion)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(undefined);

    const first = await runWaitingJobs("session-1");

    expect(first).toEqual({ left: 1, problem: "failed" });
    expect(saved).toMatchObject({ transcribed: true, text: "yes", answerQuestionId: "question-1" });
    expect(checkMoment).not.toHaveBeenCalled();

    vi.mocked(listJobs).mockResolvedValue([saved!]);
    vi.mocked(countJobs).mockResolvedValue(0);
    const second = await runWaitingJobs("session-1");

    expect(second).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).toHaveBeenCalledTimes(1);
    expect(answerQuestion).toHaveBeenCalledTimes(2);
    expect(answerQuestion).toHaveBeenLastCalledWith({
      data: { questionId: "question-1", verdict: "yes" },
    });
    expect(checkMoment).not.toHaveBeenCalled();
    expect(deleteJob).toHaveBeenCalledWith(7);
  });

  it("does not transcribe again for an already transcribed voice answer", async () => {
    vi.mocked(listJobs).mockResolvedValue([speechJob({ transcribed: true, text: "Nope." })]);

    const result = await runWaitingJobs("session-1");

    expect(result).toEqual({ left: 0, problem: null });
    expect(transcribeSpeech).not.toHaveBeenCalled();
    expect(answerQuestion).toHaveBeenCalledWith({
      data: { questionId: "question-1", verdict: "no" },
    });
    expect(checkMoment).not.toHaveBeenCalled();
  });
});
