import { useEffect } from "react";
import { AUTH_RESTORED_EVENT } from "@/lib/auth-state";
import { syncNow } from "@/lib/recorder/recovery";
import { useRecovery } from "@/lib/recorder/use-recovery";
import {
  SYNC_TAG,
  isSyncMessage,
  registerBackgroundSync,
  type SyncCapableRegistration,
} from "@/pwa/background-sync";

/**
 * Bridges Background Sync wake-ups to the existing Phase 1/2 recovery/outbox engines.
 * The page remains the only syncer: the worker just posts `snag:sync`, and the
 * existing coordinator handles open/online/visibility/manual fallbacks everywhere.
 */
export function SyncBridge() {
  const { items, outbox, online } = useRecovery();
  const pending = items.length + outbox.length;

  useEffect(() => {
    if (pending <= 0) return;
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    let cancelled = false;
    async function attempt() {
      let registration = await navigator.serviceWorker.getRegistration().catch(() => undefined);
      if (!registration && !cancelled) {
        // Hydration can run before the browser exposes the active registration.
        registration = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<undefined>((resolve) => window.setTimeout(() => resolve(undefined), 1500)),
        ]);
      }
      if (cancelled || !registration) return;
      // Best-effort: unsupported browsers and permission errors are swallowed.
      await registerBackgroundSync({
        registration: registration as unknown as SyncCapableRegistration,
        tag: SYNC_TAG,
      });
    }
    void attempt();
    return () => {
      cancelled = true;
    };
  }, [pending, online]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (isSyncMessage(event.data)) void syncNow();
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    const wake = () => {
      if (typeof navigator === "undefined" || navigator.onLine === false) return;
      void syncNow();
    };
    window.addEventListener(AUTH_RESTORED_EVENT, wake);
    return () => window.removeEventListener(AUTH_RESTORED_EVENT, wake);
  }, []);

  return null;
}
