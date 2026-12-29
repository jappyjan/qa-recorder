// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createSerialTask } from "@/lib/serial-task";

describe("createSerialTask", () => {
  it("queues a rerun for events that arrive while a refresh is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const task = vi.fn(async () => {
      calls++;
      if (calls === 1) await gate;
    });
    const refresh = createSerialTask(task);

    const first = refresh();
    // Several events arrive during the in-flight refresh: they coalesce into one rerun.
    void refresh();
    void refresh();
    void refresh();
    expect(task).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(task).toHaveBeenCalledTimes(2);

    await refresh();
    expect(task).toHaveBeenCalledTimes(3);
  });
});
