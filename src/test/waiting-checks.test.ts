// @vitest-environment node
import { describe, expect, it } from "vitest";
import { OWNER_MISMATCH_ERROR } from "@/lib/recorder/outbox";
import {
  waitingChecksCanRetry,
  waitingChecksMessage,
  waitingChecksView,
} from "@/lib/recorder/waiting-checks";

const base = {
  left: 2,
  problem: null,
  busy: false,
  waiting: false,
  offline: false,
  owner: false,
  auth: false,
  retryable: 0,
  permanent: 0,
  nextRetryAt: null,
} as const;

describe("WaitingChecks state mapping", () => {
  it("surfaces an owner mismatch as the visible owner problem even when problem is null", () => {
    const view = waitingChecksView({ ...base, owner: true, permanent: 2 });
    expect(view.ownerBlocked).toBe(true);
    expect(view.problem).toBe("owner");
    expect(view.permanent).toBe(2);
    expect(waitingChecksCanRetry(view)).toBe(false);
    expect(
      waitingChecksMessage({
        online: true,
        problem: view.problem,
        detail: view.detail,
        busy: view.busy,
        scheduled: view.scheduled,
        waiting: view.left === null,
        ownerBlocked: view.ownerBlocked,
      }),
    ).toBe(OWNER_MISMATCH_ERROR);
    expect(
      waitingChecksMessage({
        online: false,
        problem: view.problem,
        detail: view.detail,
        busy: view.busy,
        scheduled: view.scheduled,
        waiting: true,
        ownerBlocked: view.ownerBlocked,
      }),
    ).toBe(OWNER_MISMATCH_ERROR);

    const explicit = waitingChecksView({ ...base, problem: "owner" });
    expect(explicit.ownerBlocked).toBe(true);
    expect(explicit.problem).toBe("owner");
  });

  it("keeps retry available for ordinary permanent, busy and retryable states", () => {
    const permanent = waitingChecksView({ ...base, problem: "permanent", permanent: 2 });
    expect(permanent.ownerBlocked).toBe(false);
    expect(waitingChecksCanRetry(permanent)).toBe(true);
    const busy = waitingChecksView({ ...base, busy: true, nextRetryAt: 123 });
    expect(busy.scheduled).toBe(true);
    expect(waitingChecksCanRetry(busy)).toBe(true);
    const waiting = waitingChecksView({ ...base, left: 0, problem: "failed", retryable: 1 });
    expect(waiting.left).toBeNull();
    expect(waitingChecksCanRetry(waiting)).toBe(true);
  });
});
