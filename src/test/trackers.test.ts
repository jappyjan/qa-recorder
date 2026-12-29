import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seal, unseal } from "@/lib/secret-box.server";
import {
  clearCachedLinearMetadata,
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

interface TestPage<T> {
  nodes: T[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const endPage = <T>(nodes: T[]): TestPage<T> => ({
  nodes,
  pageInfo: { hasNextPage: false, endCursor: null },
});

const nextPage = <T>(nodes: T[], endCursor: string): TestPage<T> => ({
  nodes,
  pageInfo: { hasNextPage: true, endCursor },
});

type LabelNode = {
  id: string;
  name: string;
  color: string | null;
  isGroup: boolean;
  team: { id: string } | null;
};

interface MetadataFixture {
  team?: { id: string; name: string } | null;
  projects?: Record<string, TestPage<{ id: string; name: string }>>;
  members?: Record<
    string,
    TestPage<{ id: string; name: string | null; displayName: string | null }>
  >;
  states?: Record<string, TestPage<{ id: string; name: string; type: string }>>;
  labels?: Record<string, TestPage<LabelNode>>;
}

/** Stubs the Linear GraphQL calls by query and cursor; "start" means no cursor yet. */
function metadataFetch(fixture: MetadataFixture) {
  const calls: { query: string; after: string | null }[] = [];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as {
      query: string;
      variables: { teamId?: string; after?: string | null };
    };
    const after = body.variables.after ?? null;
    calls.push({ query: body.query, after });
    const page = <T>(pages: Record<string, TestPage<T>> | undefined) =>
      pages?.[after ?? "start"] ?? endPage<T>([]);
    if (body.query.includes("projects(first: 100")) {
      return Response.json({ data: { team: { projects: page(fixture.projects) } } });
    }
    if (body.query.includes("members(first: 100")) {
      return Response.json({ data: { team: { members: page(fixture.members) } } });
    }
    if (body.query.includes("states(first: 100")) {
      return Response.json({ data: { team: { states: page(fixture.states) } } });
    }
    if (body.query.includes("issueLabels(first: 250")) {
      return Response.json({ data: { issueLabels: page(fixture.labels) } });
    }
    return Response.json({
      data: {
        team: fixture.team === undefined ? { id: "team-1", name: "Mobile" } : fixture.team,
      },
    });
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, calls };
}

function cursorsFor(calls: { query: string; after: string | null }[], needle: string) {
  return calls.filter((call) => call.query.includes(needle)).map((call) => call.after);
}

it("fetches Linear team metadata across pages for every list and keeps workspace and team labels", async () => {
  const { fetch, calls } = metadataFetch({
    projects: {
      start: nextPage([{ id: "p1", name: "Mobile App" }], "p-1"),
      "p-1": endPage([{ id: "p2", name: "Web" }]),
    },
    members: {
      start: nextPage(
        [
          { id: "m1", name: "Jan", displayName: "jan" },
          { id: "m2", name: "", displayName: "Sam" },
        ],
        "m-1",
      ),
      "m-1": endPage([{ id: "m3", name: null, displayName: null }]),
    },
    states: {
      start: nextPage([{ id: "s1", name: "Triage", type: "triage" }], "s-1"),
      "s-1": endPage([{ id: "s2", name: "In Progress", type: "started" }]),
    },
    labels: {
      start: nextPage(
        [
          { id: "l1", name: "Bug", color: "#f00", isGroup: false, team: null },
          { id: "l2", name: "iOS", color: null, isGroup: false, team: { id: "team-1" } },
          { id: "l3", name: "Web", color: null, isGroup: false, team: { id: "team-2" } },
          { id: "g1", name: "Group", color: null, isGroup: true, team: { id: "team-1" } },
        ],
        "l-1",
      ),
      "l-1": nextPage(
        [{ id: "l4", name: "Crash", color: "#0f0", isGroup: false, team: null }],
        "l-2",
      ),
      "l-2": endPage([{ id: "l5", name: "UI", color: "#26b5ce", isGroup: false, team: null }]),
    },
  });

  const metadata = await fetchLinearTeamMetadata({ target: "linear", key: "k2" }, "team-1");
  expect(metadata).toEqual({
    teamId: "team-1",
    teamName: "Mobile",
    projects: [
      { id: "p1", name: "Mobile App" },
      { id: "p2", name: "Web" },
    ],
    labels: [
      { id: "l1", name: "Bug", color: "#f00" },
      { id: "l2", name: "iOS" },
      { id: "l4", name: "Crash", color: "#0f0" },
      { id: "l5", name: "UI", color: "#26b5ce" },
    ],
    members: [
      { id: "m1", name: "Jan" },
      { id: "m2", name: "Sam" },
      { id: "m3", name: "m3" },
    ],
    states: [
      { id: "s1", name: "Triage", type: "triage" },
      { id: "s2", name: "In Progress", type: "started" },
    ],
  });
  expect(cursorsFor(calls, "projects(first: 100")).toEqual([null, "p-1"]);
  expect(cursorsFor(calls, "members(first: 100")).toEqual([null, "m-1"]);
  expect(cursorsFor(calls, "states(first: 100")).toEqual([null, "s-1"]);
  expect(cursorsFor(calls, "issueLabels(first: 250")).toEqual([null, "l-1", "l-2"]);
  // One team lookup plus five list pages each for projects, members, states and labels.
  expect(fetch).toHaveBeenCalledTimes(1 + 2 + 2 + 2 + 3);
  expect(calls[0]?.query).toContain("team(id: $teamId) { id name }");
});

it("stops paginating when a cursor repeats instead of looping forever", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { fetch, calls } = metadataFetch({
      projects: {
        start: nextPage([{ id: "p1", name: "Mobile App" }], "loop"),
        loop: nextPage([{ id: "p-dup", name: "Duplicate" }], "loop"),
      },
      members: {
        start: nextPage([{ id: "m1", name: "Jan", displayName: "jan" }], "loop"),
        loop: nextPage([{ id: "m-dup", name: "Duplicate", displayName: null }], "loop"),
      },
      states: {
        start: nextPage([{ id: "s1", name: "Triage", type: "triage" }], "loop"),
        loop: nextPage([{ id: "s-dup", name: "Duplicate", type: "started" }], "loop"),
      },
      labels: {
        start: nextPage(
          [{ id: "l1", name: "Bug", color: null, isGroup: false, team: null }],
          "loop",
        ),
        loop: nextPage(
          [{ id: "l-dup", name: "Duplicate", color: null, isGroup: false, team: null }],
          "loop",
        ),
      },
    });
    const metadata = await fetchLinearTeamMetadata({ target: "linear", key: "k2" }, "team-1");
    expect(metadata.projects).toEqual([{ id: "p1", name: "Mobile App" }]);
    expect(metadata.members).toEqual([{ id: "m1", name: "Jan" }]);
    expect(metadata.states).toEqual([{ id: "s1", name: "Triage", type: "triage" }]);
    expect(metadata.labels).toEqual([{ id: "l1", name: "Bug" }]);
    expect(fetch).toHaveBeenCalledTimes(1 + 2 * 4);
    for (const needle of [
      "projects(first: 100",
      "members(first: 100",
      "states(first: 100",
      "issueLabels(first: 250",
    ]) {
      expect(cursorsFor(calls, needle)).toEqual([null, "loop"]);
    }
    expect(error).toHaveBeenCalled();
  } finally {
    error.mockRestore();
  }
});

it("rejects a missing Linear team as an access problem", async () => {
  metadataFetch({ team: null });
  await expect(
    fetchLinearTeamMetadata({ target: "linear", key: "k2" }, "missing"),
  ).rejects.toMatchObject({ problem: "access" });
});

it("caches team metadata briefly per user and team and clears it per user", async () => {
  const access = { target: "linear" as const, key: "k2" };
  const current = metadataFetch({});
  const first = await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  const second = await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  expect(second).toBe(first);
  expect(current.fetch).toHaveBeenCalledTimes(5);

  // A different user has a separate cache entry.
  const other = metadataFetch({});
  await getCachedLinearTeamMetadata("other-user", access, "team-1");
  expect(other.fetch).toHaveBeenCalledTimes(5);

  // Clearing one user's cache leaves the other user's entry alone.
  clearCachedLinearMetadata("cache-user");
  const afterClear = metadataFetch({});
  await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  expect(afterClear.fetch).toHaveBeenCalledTimes(5);
  const otherAgain = metadataFetch({});
  await getCachedLinearTeamMetadata("other-user", access, "team-1");
  expect(otherAgain.fetch).toHaveBeenCalledTimes(0);

  // Resetting all entries forces a fresh fetch.
  resetLinearMetadataCache();
  const fresh = metadataFetch({});
  await getCachedLinearTeamMetadata("cache-user", access, "team-1");
  expect(fresh.fetch).toHaveBeenCalledTimes(5);
  expect(fresh.calls[0]?.query).toContain("team(id: $teamId)");
});
