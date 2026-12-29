// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SYNC_MESSAGE,
  SYNC_TAG,
  isSyncMessage,
  registerBackgroundSync,
} from "@/pwa/background-sync";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Background Sync bridge helpers", () => {
  it("registers the snag-sync tag with a service worker registration", async () => {
    const register = vi.fn(async () => undefined);
    await expect(registerBackgroundSync({ registration: { sync: { register } } })).resolves.toBe(
      "registered",
    );
    expect(register).toHaveBeenCalledWith(SYNC_TAG);
    expect(SYNC_TAG).toBe("snag-sync");

    await registerBackgroundSync({ registration: { sync: { register } }, tag: "custom" });
    expect(register).toHaveBeenLastCalledWith("custom");
  });

  it("reports unsupported when there is no service worker or SyncManager", async () => {
    await expect(registerBackgroundSync({ registration: null })).resolves.toBe("unsupported");
    await expect(registerBackgroundSync({ registration: {} })).resolves.toBe("unsupported");
    vi.stubGlobal("navigator", {});
    await expect(registerBackgroundSync()).resolves.toBe("unsupported");
  });

  it("looks up the active registration via navigator.serviceWorker", async () => {
    const register = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({ sync: { register } })),
      },
    });
    await expect(registerBackgroundSync()).resolves.toBe("registered");
    expect(register).toHaveBeenCalledWith("snag-sync");

    vi.stubGlobal("navigator", {
      serviceWorker: { getRegistration: vi.fn(async () => undefined) },
    });
    await expect(registerBackgroundSync()).resolves.toBe("unsupported");

    vi.stubGlobal("navigator", {
      serviceWorker: {
        getRegistration: vi.fn(async () => {
          throw new Error("boom");
        }),
      },
    });
    await expect(registerBackgroundSync()).resolves.toBe("failed");
  });

  it("swallows permission and registration errors", async () => {
    await expect(
      registerBackgroundSync({
        registration: {
          sync: {
            register: async () => {
              throw Object.assign(new Error("denied"), { name: "NotAllowedError" });
            },
          },
        },
      }),
    ).resolves.toBe("denied");
    await expect(
      registerBackgroundSync({
        registration: {
          sync: {
            register: async () => {
              throw new Error("unexpected");
            },
          },
        },
      }),
    ).resolves.toBe("failed");
  });

  it("recognizes only the snag:sync wake-up message", () => {
    expect(isSyncMessage({ type: SYNC_MESSAGE, reason: "background-sync" })).toBe(true);
    expect(isSyncMessage({ type: "other" })).toBe(false);
    expect(isSyncMessage(null)).toBe(false);
    expect(isSyncMessage("snag:sync")).toBe(false);
  });
});
