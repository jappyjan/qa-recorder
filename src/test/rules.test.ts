import { describe, expect, it } from "vitest";
import {
  findingSchema,
  isPeak,
  parseEach,
  planFinding,
  routeFinding,
  type KnownEntry,
} from "@/lib/ai-rules";
import { decideResend, validTrackerDestination } from "@/lib/export-rules";
import { RecordingClock } from "@/lib/recorder/clock";
import { pickHistory } from "@/lib/recorder/frame-history";
import { compareThumbs, shouldCheck, THUMB_HEIGHT, THUMB_WIDTH } from "@/lib/recorder/frame-rules";
import { SpeechDetector } from "@/lib/recorder/speech";

describe("AI findings", () => {
  it("become an issue when certain, a question when doubtful and nothing when weak", () => {
    expect([0.95, 0.55, 0.1].map(routeFinding)).toEqual(["issue", "question", "drop"]);
  });
});

describe("AI answers", () => {
  it("keep a finding that names no place on screen", () => {
    const [finding] = parseEach(findingSchema, [{ title: "Slow to load", confidence: 0.9 }]);
    expect(finding).toMatchObject({ title: "Slow to load", region: null, severity: "medium" });
  });
});

describe("one problem, one issue", () => {
  const seen: KnownEntry = {
    ref: "I1",
    id: "a",
    kind: "issue",
    title: "Connecting dialog hangs",
    closed: false,
    sources: ["picture"],
  };
  const said = { title: "No device is found", confidence: 0.9, same_as: "I1" };

  it("adds what is said to the issue the AI already spotted", () => {
    expect(planFinding(said, "speech", [seen])).toEqual({ action: "attach", entry: seen });
  });
  it("adds what is seen to an issue that was only spoken", () => {
    const spoken = { ...seen, sources: ["speech"] };
    expect(planFinding(said, "picture", [spoken])).toEqual({ action: "attach", entry: spoken });
  });
  it("answers the open question about the same problem", () => {
    const question: KnownEntry = { ...seen, ref: "Q1", kind: "question" };
    expect(planFinding({ ...said, same_as: "Q1" }, "speech", [question])).toEqual({
      action: "confirm",
      entry: question,
    });
  });
  it("keeps a different problem as its own issue", () => {
    expect(planFinding({ ...said, same_as: null }, "speech", [seen])).toEqual({ action: "issue" });
  });
  it("does not bring back a dismissed problem", () => {
    expect(planFinding(said, "speech", [{ ...seen, closed: true }])).toEqual({ action: "drop" });
  });
});

describe("recording time", () => {
  it("leaves out the time spent paused", () => {
    const clock = new RecordingClock();
    clock.start(1_000);
    clock.pause(11_000);
    clock.resume(71_000);
    expect(clock.position(76_000)).toBe(15_000);
  });
});

describe("sending an issue again", () => {
  const now = Date.parse("2026-12-29T12:00:00Z");
  it("never sends an issue that was already sent", () => {
    expect(decideResend({ status: "sent", attempted_at: "2026-12-01T00:00:00Z" }, now)).toBe(
      "already-sent",
    );
  });
  it("waits while another send is still running", () => {
    expect(decideResend({ status: "sending", attempted_at: "2026-12-29T11:59:30Z" }, now)).toBe(
      "in-progress",
    );
  });
  it("looks for an existing issue before repeating a send that got no answer", () => {
    expect(decideResend({ status: "sending", attempted_at: "2026-12-29T11:00:00Z" }, now)).toBe(
      "check-then-retry",
    );
  });
});

describe("DeepSeek prices", () => {
  it("double on weekdays from 06:00 to 10:00 UTC, not at weekends", () => {
    expect(isPeak(new Date("2026-12-29T07:00:00Z"))).toBe(true);
    expect(isPeak(new Date("2026-12-29T11:00:00Z"))).toBe(false);
    expect(isPeak(new Date("2026-12-27T07:00:00Z"))).toBe(false);
  });
});

describe("picture checks", () => {
  it("skip an unchanged picture and wait at least 4 seconds between checks", () => {
    const before = new Uint8Array(THUMB_WIDTH * THUMB_HEIGHT);
    const after = before.slice().fill(255, 0, 500);
    const change = compareThumbs(before, after).ratio;
    expect(shouldCheck(60_000, compareThumbs(before, before).ratio, 0)).toBe(false);
    expect(shouldCheck(3_000, change, 0)).toBe(false);
    expect(shouldCheck(4_000, change, 0)).toBe(true);
  });
});

describe("earlier picture frames", () => {
  it("spreads at most three frames from the oldest to the newest, in time order", () => {
    expect(pickHistory([1, 2, 3])).toEqual([1, 2, 3]);
    expect(pickHistory([1, 2, 3, 4, 5, 6, 7])).toEqual([1, 4, 7]);
    expect(pickHistory([1, 2, 3, 4], 2)).toEqual([1, 4]);
    expect(pickHistory([])).toEqual([]);
  });
});

describe("speech", () => {
  it("is cut into one clip at a pause", () => {
    const detector = new SpeechDetector(48_000);
    const block = (level: number) =>
      Float32Array.from({ length: 4_800 }, (_, i) => level * Math.sin(i / 10));
    const clips = [
      ...Array.from({ length: 5 }, () => block(0)),
      ...Array.from({ length: 20 }, () => block(0.3)),
      ...Array.from({ length: 15 }, () => block(0)),
    ].flatMap((input) => detector.push(input) ?? []);
    expect(clips).toHaveLength(1);
    // 2 seconds of speech plus the short lead-in and the pause that ended it.
    expect(clips[0]?.samples.length).toBeGreaterThan(2 * 16_000);
    expect(clips[0]?.samples.length).toBeLessThan(3.5 * 16_000);
  });
});

describe("tracker destinations", () => {
  it("accepts GitHub owner/repo and Linear team ids but no dot segments", () => {
    expect(validTrackerDestination("me/app")).toBe(true);
    expect(validTrackerDestination("team-123")).toBe(true);
    for (const bad of [
      ".",
      "..",
      "me/..",
      "../app",
      "me/./app",
      "",
      "a/b/c",
      "me/app x",
      "me//app",
    ]) {
      expect(validTrackerDestination(bad), bad).toBe(false);
    }
  });
});
