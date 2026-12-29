import { useEffect, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import {
  applyServiceWorkerUpdate,
  getUpdateReady,
  registerServiceWorker,
  subscribeUpdateReady,
} from "@/pwa/register";

/** Registers the production service worker and shows the manual update prompt. */
export function PwaManager() {
  const ready = useSyncExternalStore(subscribeUpdateReady, getUpdateReady, getUpdateReady);
  useEffect(() => {
    void registerServiceWorker();
  }, []);
  if (!ready) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 flex max-w-sm flex-wrap items-center gap-3 rounded-lg border bg-card px-4 py-3 text-sm shadow-lg"
    >
      <span>A new version of Snag is ready.</span>
      <Button size="sm" variant="outline" onClick={applyServiceWorkerUpdate}>
        Reload to update
      </Button>
    </div>
  );
}
