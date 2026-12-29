import { QueryClient } from "@tanstack/react-query";
import { createRouter, rootRouteId } from "@tanstack/react-router";
import { describe, expect, it } from "vitest";

import { routeTree } from "@/routeTree.gen";

// Match routes without running loaders or rendering: loaders may need a server or
// network the test run lacks, and jsdom never loads the stylesheets React waits on.
describe("App routing", () => {
  it("matches a page for / instead of falling back to not found", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });

    const matches = router.matchRoutes("/");

    expect(matches.at(-1)?.routeId).not.toBe(rootRouteId);
  });

  it("still matches the auth, recording, session list and review routes", () => {
    const router = createRouter({ routeTree, context: { queryClient: new QueryClient() } });
    const cases: [string, string][] = [
      ["/auth", "/auth"],
      ["/record", "/_authenticated/record"],
      ["/sessions", "/_authenticated/sessions/"],
      ["/sessions/11111111-1111-4111-8111-111111111111", "/_authenticated/sessions/$sessionId"],
    ];
    for (const [path, routeId] of cases) {
      const matches = router.matchRoutes(path);
      expect(matches.at(-1)?.routeId, path).toBe(routeId);
    }
  });
});
