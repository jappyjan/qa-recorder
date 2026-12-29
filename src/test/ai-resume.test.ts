// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  runWaitingJobs: vi.fn(),
  retryDelay: vi.fn((_problem: string, failures: number) =>
    Math.min(30_000, 3000 * 2 ** (failures - 1)),
  ),
  countJobs: vi.fn(),
}));

vi.mock("@/lib/recorder/ai-pipeline", () => ({
  runWaitingJobs: deps.runWaitingJobs,
  retryDelay: deps.retryDelay,
}));
vi.mock("@/lib/recorder/local-store", () => ({
  countJobs: deps.countJobs,
}));

import { createAiJobResumer, type AiResumeState } from "@/lib/recorder/ai-resume";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("AI resumer failure safety", () => {
  it("never finishes or drops retries when both runWaitingJobs and countJobs throw", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    deps.runWaitingJobs.mockRejectedValue(new Error("pipeline threw"));
    deps.countJobs.mockRejectedValue(new Error("indexeddb unavailable"));
    const states: AiResumeState[] = [];
    const onFinished = vi.fn();
    const resumer = createAiJobResumer("session-1", {
      onState: (state) => states.push(state),
      onFinished,
    });

    const first = await resumer.kick();
    expect(first.left).toBe(1);
    expect(first.problem).toBe("failed");
    expect(first.nextRetryAt).not.toBeNull();
    expect(onFinished).not.toHaveBeenCalled();
    expect(states.at(-1)?.nextRetryAt).not.toBeNull();

    deps.runWaitingJobs.mockResolvedValue({ left: 0, problem: null, retryable: 0 });
    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(onFinished).toHaveBeenCalledTimes(1));
    expect(deps.runWaitingJobs).toHaveBeenCalledTimes(2);
    resumer.stop();
  });

  it("still schedules a retry and skips onFinished when countJobs reports zero after a throw", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    deps.runWaitingJobs.mockRejectedValue(new Error("pipeline threw"));
    deps.countJobs.mockResolvedValue(0);
    const onFinished = vi.fn();
    const resumer = createAiJobResumer("session-1", { onFinished });

    const first = await resumer.kick();
    expect(first.problem).toBe("failed");
    expect(first.left).toBe(1);
    expect(first.retryable).toBe(1);
    expect(first.nextRetryAt).not.toBeNull();
    expect(onFinished).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(deps.runWaitingJobs).toHaveBeenCalledTimes(2));
    expect(onFinished).not.toHaveBeenCalled();
    resumer.stop();
  });
});
