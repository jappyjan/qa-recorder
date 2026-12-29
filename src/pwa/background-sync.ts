/**
 * Best-effort Background Sync registration (Chromium) plus the message contract
 * used by the service worker wake-up. Unsupported browsers simply fall back to the
 * recovery coordinator's next-open / online / visibility / manual triggers.
 */
export const SYNC_TAG = "snag-sync";
export const SYNC_MESSAGE = "snag:sync";

export type BackgroundSyncResult = "registered" | "unsupported" | "denied" | "failed";

interface SyncManagerLike {
  register(tag: string): Promise<void>;
}

export interface SyncCapableRegistration {
  sync?: SyncManagerLike;
}

export function isSyncMessage(data: unknown): boolean {
  return (
    typeof data === "object" && data !== null && (data as { type?: unknown }).type === SYNC_MESSAGE
  );
}

export interface RegisterBackgroundSyncOptions {
  /** Inject a registration in tests. Pass null to simulate "no service worker". */
  registration?: SyncCapableRegistration | null;
  tag?: string;
}

export async function registerBackgroundSync(
  options: RegisterBackgroundSyncOptions = {},
): Promise<BackgroundSyncResult> {
  let registration: SyncCapableRegistration | null | undefined = options.registration;
  if (registration === undefined) {
    if (typeof navigator === "undefined") return "unsupported";
    const container = (navigator as Navigator & { serviceWorker?: ServiceWorkerContainer })
      .serviceWorker;
    if (!container || typeof container.getRegistration !== "function") return "unsupported";
    try {
      registration = (await container.getRegistration()) as SyncCapableRegistration | undefined;
    } catch {
      return "failed";
    }
    if (!registration) return "unsupported";
  }
  if (!registration || !registration.sync || typeof registration.sync.register !== "function") {
    return "unsupported";
  }
  try {
    await registration.sync.register(options.tag ?? SYNC_TAG);
    return "registered";
  } catch (error) {
    const name =
      typeof error === "object" && error !== null ? (error as { name?: unknown }).name : undefined;
    if (name === "NotAllowedError" || name === "SecurityError") return "denied";
    return "failed";
  }
}
