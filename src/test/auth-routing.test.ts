// @vitest-environment node
import { describe, expect, it } from "vitest";
import { decideAuthenticatedRoute, decideAuthRoute, decideIndexRoute } from "@/lib/auth-routing";
import {
  SIGNED_IN_COOKIE,
  SIGNED_IN_COOKIE_PATH,
  clearSignedInMarkerCookie,
  hasSignedInMarker,
  normalizeAuthSearch,
  signInNotice,
} from "@/lib/auth-search";
import type { ViewerResolution } from "@/lib/viewer-resolver";

const VIEWER = { userId: "user-1", email: "qa@example.com" };
const resolutions: ViewerResolution[] = [
  { status: "authenticated", viewer: VIEWER, source: "server", offline: false },
  { status: "authenticated", viewer: VIEWER, source: "cache", offline: true },
  { status: "signed-out", offline: false, expired: true },
  { status: "signed-out", offline: false, expired: false },
  { status: "offline-no-viewer" },
];

describe("auth route decisions", () => {
  it("routes /, /auth and protected routes for each viewer resolution", () => {
    expect(decideIndexRoute(resolutions[0]!)).toEqual({ to: "/sessions" });
    expect(decideIndexRoute(resolutions[1]!)).toEqual({ to: "/sessions" });
    expect(decideIndexRoute(resolutions[2]!)).toEqual({
      to: "/auth",
      search: { expired: true },
    });
    expect(decideIndexRoute(resolutions[2]!, { problem: true })).toEqual({
      to: "/auth",
      search: { problem: true },
    });
    expect(decideIndexRoute(resolutions[3]!)).toEqual({ to: "/auth", search: {} });
    expect(decideIndexRoute(resolutions[4]!)).toEqual({
      to: "/auth",
      search: { offline: true },
    });

    expect(decideAuthRoute(resolutions[0]!)).toEqual({ redirect: true, to: "/sessions" });
    expect(decideAuthRoute(resolutions[1]!)).toEqual({ redirect: true, to: "/sessions" });
    expect(decideAuthRoute(resolutions[2]!)).toEqual({ redirect: false });
    expect(decideAuthRoute(resolutions[4]!)).toEqual({ redirect: false });

    expect(decideAuthenticatedRoute(resolutions[0]!)).toEqual({ allow: true });
    expect(decideAuthenticatedRoute(resolutions[1]!)).toEqual({ allow: true });
    expect(decideAuthenticatedRoute(resolutions[2]!)).toEqual({
      allow: false,
      search: { expired: true },
    });
    expect(decideAuthenticatedRoute(resolutions[3]!)).toEqual({ allow: false, search: {} });
    expect(decideAuthenticatedRoute(resolutions[4]!)).toEqual({
      allow: false,
      search: { offline: true },
    });
  });

  it("cannot bounce between /auth and a protected route for the same resolution", () => {
    for (const resolution of resolutions) {
      const fromIndex = decideIndexRoute(resolution);
      if (fromIndex.to === "/sessions") {
        expect(decideAuthenticatedRoute(resolution), JSON.stringify(resolution)).toEqual({
          allow: true,
        });
      } else {
        // /auth must stay put for every resolution that index sends to /auth.
        expect(decideAuthRoute(resolution), JSON.stringify(resolution)).toEqual({
          redirect: false,
        });
      }

      const fromAuth = decideAuthRoute(resolution);
      if (fromAuth.redirect) {
        expect(decideAuthenticatedRoute(resolution), JSON.stringify(resolution)).toEqual({
          allow: true,
        });
      }

      const fromProtected = decideAuthenticatedRoute(resolution);
      if (!fromProtected.allow) {
        expect(decideAuthRoute(resolution), JSON.stringify(resolution)).toEqual({
          redirect: false,
        });
      }
    }
  });

  it("normalizes problem, expired and offline auth search flags", () => {
    expect(normalizeAuthSearch({ expired: "1" })).toEqual({ expired: true });
    expect(normalizeAuthSearch({ expired: true })).toEqual({ expired: true });
    expect(normalizeAuthSearch({ offline: "true" })).toEqual({ offline: true });
    expect(normalizeAuthSearch({ problem: 1, expired: "1", offline: true, other: "1" })).toEqual({
      problem: true,
      expired: true,
      offline: true,
    });
    expect(normalizeAuthSearch({ expired: "false", offline: "0" })).toEqual({});
  });

  it("detects only the server-set sign-in marker cookie and builds its expiry", () => {
    expect(hasSignedInMarker(`${SIGNED_IN_COOKIE}=1`)).toBe(true);
    expect(hasSignedInMarker(`theme=dark; ${SIGNED_IN_COOKIE}=1; other=x`)).toBe(true);
    expect(hasSignedInMarker("")).toBe(false);
    expect(hasSignedInMarker(`${SIGNED_IN_COOKIE}=0`)).toBe(false);
    expect(hasSignedInMarker(`${SIGNED_IN_COOKIE}=true`)).toBe(false);
    expect(hasSignedInMarker("signedIn=1")).toBe(false);
    expect(clearSignedInMarkerCookie()).toBe(
      `${SIGNED_IN_COOKIE}=; Path=${SIGNED_IN_COOKIE_PATH}; Max-Age=0; SameSite=Lax`,
    );
    expect(clearSignedInMarkerCookie(true)).toBe(
      `${SIGNED_IN_COOKIE}=; Path=${SIGNED_IN_COOKIE_PATH}; Max-Age=0; SameSite=Lax; Secure`,
    );
  });

  it("ignores the stale offline notice once the browser is back online", () => {
    expect(signInNotice({ online: false, offline: true })).toBe(
      "You're offline. Connect to the internet to sign in.",
    );
    expect(signInNotice({ online: true, offline: true })).toBeNull();
    expect(signInNotice({ online: true, expired: true })).toBe(
      "Your session ended. Sign in again to keep syncing.",
    );
    expect(signInNotice({ online: true })).toBeNull();
  });
});
