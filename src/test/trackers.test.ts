import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seal, unseal } from "@/lib/secret-box.server";
import {
  createInTracker,
  fetchLinearTeamMetadata,
  getCachedLinearTeamMetadata,
  resetLinearMetadataCache,
  whoOwns,
} from "@/lib/trackers.server";
import type { Issue } from "@/lib/domain";

beforeEach(() => vi.stubEnv("APP_ENCRYPTION_KEY", "test-only"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetLinearMetadataCache();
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

function sentInput(fetch: ReturnType<typeof answer>): Record<string, unknown> {
  const [, init] = fetch.mock.calls[0]!;
  const body = JSON.parse(String(init.body)) as {
    query: string;
    variables: { input: Record<string, unknown> };
  };
  return body.variables.input;
}

it("sends Linear project, labels, assignee, state and priority on create", async () => {
  const fetch = answer({ data: { issueCreate: { issue: { identifier: "APP-4", url: "u4" } } } });
  const sent = await createInTracker(
    { target: "linear", key: "k2" },
    "team-1",
    "export-id",
    { title: "Crash on launch", severity: "low" } as Issue,
    "Body",
    { priority: 1, projectId: "p1", labelIds: ["l1", "l2"], assigneeId: "m1", stateId: "s1" },
  );
  expect(sent).toEqual({ ref: "APP-4", url: "u4" });
  expect(sentInput(fetch)).toEqual({
    id: "export-id",
    teamId: "team-1",
    title: "Crash on launch",
    description: "Body",
    priority: 1,
    projectId: "p1",
    labelIds: ["l1", "l2"],
    assigneeId: "m1",
    stateId: "s1",
  });
});

it("omits unset Linear fields and keeps id and severity priority", async () => {
  const fetch = answer({ data: { issueCreate: { issue: { identifier: "APP-5", url: "u5" } } } });
  await createInTracker({ target: "linear", key: "k2" }, "team-1", "export-id", issue, "Text");
  expect(sentInput(fetch)).toEqual({
    id: "export-id",
    teamId: "team-1",
    title: "Button does nothing",
    description: "Text",
    priority: 2,
  });

  const second = answer({ data: { issueCreate: { issue: { identifier: "APP-6", url: "u6" } } } });
  await createInTracker({ target: "linear", key: "k2" }, "team-1", "export-id", issue, "Text", {
    priority: 0,
    labelIds: [],
  });
  expect(sentInput(second)).toEqual({
    id: "export-id",
    teamId: "team-1",
    title: "Button does nothing",
    description: "Text",
    priority: 0,
  });
});

it("leaves GitHub sends unchanged when Linear fields are supplied", async () => {
  const fetch = answer({ number: 8, html_url: "https://github.com/me/app/issues/8" });
  await createInTracker({ target: "github", key: "k1" }, "me/app", "exp", issue, "Text", {
    priority: 1,
    projectId: "p1",
    labelIds: ["l1"],
    assigneeId: "m1",
    stateId: "s1",
  });
  const [, init] = fetch.mock.calls[0]!;
  expect(JSON.parse(String(init.body))).toEqual({
    title: "Button does nothing",
    body: "Text\n\n<!-- snag:exp -->",
  });
});

const teamPage = (
  labels: {
    id: string;
    name: string;
    color: string | null;
    isGroup: boolean;
    team: { id: string } | null;
  }[],
  hasNextPage: boolean,
  endCursor: string | null,
) => ({
  data: {
    team: {
      id: "team-1",
      name: "Mobile",
      projects: { nodes: [{ id: "p1", name: "Mobile App" }] },
      members: {
        nodes: [
          { id: "m1", name: "Jan", displayName: "jan" },
          { id: "m2", name: "", displayName: "Sam" },
          { id: "m3", name: null, displayName: null },
        ],
      },
      states: { nodes: [{ id: "s1", name: "Triage", type: "triage" }] },
    },
    issueLabels: {
      nodes: labels,
      pageInfo: { hasNextPage, endCursor },
    },
  },
});

it("fetches Linear team metadata, paginating labels and keeping workspace and team labels", async () => {
  const pages: Record<string, unknown> = {
    first: teamPage(
      [
        { id: "l1", name: "Bug", color: "#f00", isGroup: false, team: null },
        { id: "l2", name: "iOS", color: null, isGroup: false, team: { id: "team-1" } },
        { id: "l3", name: "Web", color: null, isGroup: false, team: { id: "team-2" } },
        { id: "g1", name: "Group", color: null, isGroup: true, team: { id: "team-1" } },
      ],
      true,
      "cursor-1",
    ),
    second: teamPage(
      [{ id: "l4", name: "Crash", color: "#0f0", isGroup: false, team: null }],
      false,
      null,
    ),
  };
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { variables: { after: string | null } };
    return Response.json(body.variables.after ? pages["second"] : pages["first"]);
  });
  vi.stubGlobal("fetch", fetch);

  const metadata = await fetchLinearTeamMetadata({ target: "linear", key: "k2" }, "team-1");
  expect(fetch).toHaveBeenCalledTimes(2);
  const firstBody = JSON.parse(String(fetch.mock.calls[0]![1].body)) as {
    variables: { teamId: string; after: string | null };
  };
  const secondBody = JSON.parse(String(fetch.mock.calls[1]![1].body)) as {
    variables: { teamId: string; after: string | null };
  };
  expect(firstBody.variables).toEqual({ teamId: "team-1", after: null });
  expect(secondBody.variables).toEqual({ teamId: "team-1", after: "cursor-1" });
  expect(metadata).toEqual({
    teamId: "team-1",
    teamName: "Mobile",
    projects: [{ id: "p1", name: "Mobile App" }],
    labels: [
      { id: "l1", name: "Bug", color: "#f00" },
      { id: "l2", name: "iOS" },
      { id: "l4", name: "Crash", color: "#0f0" },
    ],
    members: [
      { id: "m1", name: "Jan" },
      { id: "m2", name: "Sam" },
      { id: "m3", name: "m3" },
    ],
    states: [{ id: "s1", name: "Triage", type: "triage" }],
  });
});

it("rejects a missing Linear team as an access problem", async () => {
  answer({
    data: {
      team: null,
      issueLabels: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    },
  });
  await expect(
    fetchLinearTeamMetadata({ target: "linear", key: "k2" }, "missing"),
  ).rejects.toMatchObject({ problem: "access" });
});

it("caches team metadata briefly per user and team", async () => {
  const fetch = answer(teamPage([], false, null));
  const access = { target: "linear" as const, key: "k2" };
  const first = await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  const second = await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  expect(second).toBe(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  await getCachedLinearTeamMetadata("other-user", access, "team-1");
  expect(fetch).toHaveBeenCalledTimes(2);
  resetLinearMetadataCache();
  await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  expect(fetch).toHaveBeenCalledTimes(3);
});
