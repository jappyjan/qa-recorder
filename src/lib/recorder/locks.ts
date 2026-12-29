import {
  LEASE_HEARTBEAT_MS,
  LEASE_TTL_MS,
  claimLockLease,
  getLockLease,
  refreshLockLease,
  refreshRecordingLease,
  releaseLockLease,
  releaseRecordingLease,
  takeRecordingLease,
} from "./local-store";
import { TAB_ID } from "./tab-id";

export const sessionLockName = (sessionId: string) => `snag:session:${sessionId}`;
export const aiLockName = (sessionId: string) => `snag:ai:${sessionId}`;

export function hasWebLocks(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.locks === "object" &&
    navigator.locks !== null &&
    typeof navigator.locks.request === "function"
  );
}

export type LockResult<T> = { acquired: true; value: T } | { acquired: false };

/** Runs work only if no other tab holds the named lock, falling back to an IDB lease. */
export async function withExclusiveLock<T>(
  name: string,
  work: () => Promise<T>,
): Promise<LockResult<T>> {
  if (hasWebLocks()) {
    return navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return { acquired: false as const };
      return { acquired: true as const, value: await work() };
    });
  }

  if (!(await claimLockLease(name, TAB_ID))) return { acquired: false };
  const timer = setInterval(() => {
    void refreshLockLease(name, TAB_ID).catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  try {
    return { acquired: true, value: await work() };
  } finally {
    clearInterval(timer);
    await releaseLockLease(name, TAB_ID).catch(() => undefined);
  }
}

/** Whether a named lock is currently held elsewhere (Web Locks query, else lease heartbeat). */
export async function isLockHeld(name: string): Promise<boolean> {
  if (hasWebLocks() && typeof navigator.locks.query === "function") {
    try {
      const state = await navigator.locks.query();
      return (
        state.held?.some((lock) => lock.name === name) ??
        state.pending?.some((lock) => lock.name === name) ??
        false
      );
    } catch {
      // Fall through to the lease fallback.
    }
  }
  const lease = await getLockLease(name);
  return lease !== undefined && Date.now() - lease.heartbeatAt < LEASE_TTL_MS;
}

export function startRecordingHeartbeat(sessionId: string): () => void {
  const timer = setInterval(() => {
    void refreshRecordingLease(sessionId, TAB_ID).catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

export interface SessionOwnership {
  release(): Promise<void>;
}

/**
 * Owns a session for this tab across recording or recovery. Uses a Web Lock so a
 * crashed/reloaded tab releases immediately, plus a heartbeat lease in IndexedDB
 * as fallback when Web Locks is unavailable.
 */
export async function takeSessionOwnership(sessionId: string): Promise<SessionOwnership | null> {
  const name = sessionLockName(sessionId);
  if (hasWebLocks()) {
    let grant!: (value: boolean) => void;
    let settled = false;
    const granted = new Promise<boolean>((resolve) => (grant = resolve));
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const lockPromise = navigator.locks
      .request(name, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          settled = true;
          grant(false);
          return;
        }
        settled = true;
        grant(true);
        await held;
      })
      .catch((error: unknown) => {
        if (!settled) {
          settled = true;
          grant(false);
        }
        console.error("The session lock could not be taken", error);
      });
    const acquired = await granted;
    if (!acquired) {
      await lockPromise.catch(() => undefined);
      return null;
    }
    try {
      await takeRecordingLease(sessionId, TAB_ID);
    } catch (error) {
      // Never leave the granted Web Lock held when the lease write fails.
      finish();
      await lockPromise.catch(() => undefined);
      throw error;
    }
    const stopHeartbeat = startRecordingHeartbeat(sessionId);
    return {
      release: async () => {
        stopHeartbeat();
        finish();
        await lockPromise.catch(() => undefined);
        await releaseRecordingLease(sessionId, TAB_ID).catch(() => undefined);
      },
    };
  }

  if (!(await claimLockLease(name, TAB_ID))) return null;
  try {
    await takeRecordingLease(sessionId, TAB_ID);
  } catch (error) {
    await releaseLockLease(name, TAB_ID).catch(() => undefined);
    throw error;
  }
  const timer = setInterval(() => {
    void refreshLockLease(name, TAB_ID).catch(() => undefined);
    void refreshRecordingLease(sessionId, TAB_ID).catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  return {
    release: async () => {
      clearInterval(timer);
      await releaseRecordingLease(sessionId, TAB_ID).catch(() => undefined);
      await releaseLockLease(name, TAB_ID).catch(() => undefined);
    },
  };
}

export type TabMessage =
  | { type: "changed"; sessionId?: string }
  | { type: "progress"; sessionId: string; label: string; fraction: number };

let channel: BroadcastChannel | null | undefined;

function getChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("snag-sync") : null;
  return channel;
}

export function notifyTabs(message: TabMessage): void {
  try {
    getChannel()?.postMessage(message);
  } catch {
    // Another tab not hearing us only delays its view update.
  }
}

export function subscribeTabs(handler: (message: TabMessage) => void): () => void {
  const current = getChannel();
  if (!current) return () => undefined;
  const listener = (event: MessageEvent<TabMessage>) => handler(event.data);
  current.addEventListener("message", listener);
  return () => current.removeEventListener("message", listener);
}
