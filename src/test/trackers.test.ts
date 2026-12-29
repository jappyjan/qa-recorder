import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seal, unseal } from "@/lib/secret-box.server";
import { createInTracker, whoOwns } from "@/lib/trackers.server";
import type { Issue } from "@/lib/domain";

beforeEach(() => vi.stubEnv("APP_ENCRYPTION_KEY", "test-only"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const answer = (body: unknown, status = 200) => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const issue = { title: "Button does nothing", severity: "high" } as Issue;

it("stores a key unreadably and opens it only for the account it belongs to", async () => {
  const sealed = await seal("my-key", "tracker:me:github");
  expect(sealed).not.toContain("my-key");
  expect(await unseal(sealed, "tracker:me:github")).toBe("my-key");
  await expect(unseal(sealed, "tracker:someone-else:github")).rejects.toThrow();
});

it("sends an issue straight to GitHub with the account's own key", async () => {
  const fetch = answer({ number: 7, html_url: "https://github.com/me/app/issues/7" });
  const sent = await createInTracker({ target: "github", key: "k1" }, "me/app", "x", issue, "Text");
  expect(sent).toEqual({ ref: "#7", url: "https://github.com/me/app/issues/7" });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://api.github.com/repos/me/app/issues");
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer k1");
});

it("sends an issue straight to Linear with the account's own key", async () => {
  const fetch = answer({ data: { issueCreate: { issue: { identifier: "APP-3", url: "u" } } } });
  const sent = await createInTracker({ target: "linear", key: "k2" }, "team", "x", issue, "Text");
  expect(sent).toEqual({ ref: "APP-3", url: "u" });
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://api.linear.app/graphql");
  expect(new Headers(init.headers).get("Authorization")).toBe("k2");
});

it("tells a wrong key apart from a missing permission", async () => {
  answer({}, 401);
  await expect(whoOwns({ target: "github", key: "k" })).rejects.toMatchObject({ problem: "key" });
  answer({}, 403);
  await expect(whoOwns({ target: "github", key: "k" })).rejects.toMatchObject({
    problem: "access",
  });
});
