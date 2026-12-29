/** Runs an async task one at a time; triggers during a run queue exactly one rerun. */
export function createSerialTask(task: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let pending = false;
  return () => {
    if (running) {
      pending = true;
      return running;
    }
    running = (async () => {
      do {
        pending = false;
        await task();
      } while (pending);
    })().finally(() => {
      running = null;
    });
    return running;
  };
}
