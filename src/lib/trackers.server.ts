import { getTrackerKey } from "./data.server";
import type { Issue } from "./domain";
import { severityPriority, type LinearLabel, type LinearTeamMetadata } from "./linear-fields";
import { unseal } from "./secret-box.server";
import type { Destination, Target, TrackerProblem } from "./trackers";

export interface Sent {
  ref: string;
  url: string;
}

/** A tracker together with the key of the account that uses it. */
export interface Access {
  target: Target;
  key: string;
}

export class TrackerError extends Error {
  constructor(
    readonly problem: TrackerProblem,
    message: string,
  ) {
    super(message);
  }
}

export const keyPurpose = (userId: string, target: Target) => `tracker:${userId}:${target}`;

/** The signed-in account's own connection, or null when it has none. */
export async function loadAccess(userId: string, target: Target): Promise<Access | null> {
  const encrypted = await getTrackerKey(userId, target);
  if (!encrypted) return null;
  try {
    return { target, key: await unseal(encrypted, keyPurpose(userId, target)) };
  } catch (failure) {
    console.error(`The stored ${target} key can't be read`, failure);
    throw new TrackerError("key", `The stored ${target} key can't be read`);
  }
}

async function github(key: string, path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${key}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "User-Agent": "Snag",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (response.ok) return response;
  const body = await response.text();
  console.error(`github request failed [${response.status}]: ${body.slice(0, 1000)}`);
  const limited = response.headers.get("x-ratelimit-remaining") === "0";
  const refused = [403, 404, 410].includes(response.status) && !limited;
  throw new TrackerError(
    response.status === 401 ? "key" : refused ? "access" : "failed",
    `github returned ${response.status}`,
  );
}

async function linear<T>(
  key: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: key, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const text = await response.text();
  let body: { data?: T; errors?: { message: string; extensions?: { code?: string } }[] } = {};
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    // An outage can answer with a web page; the status below says enough.
  }
  if (response.ok && body.data && !body.errors?.length) return body.data;
  console.error(`linear request failed [${response.status}]: ${text.slice(0, 1000)}`);
  const code = body.errors?.[0]?.extensions?.code;
  throw new TrackerError(
    response.status === 401 || code === "AUTHENTICATION_ERROR"
      ? "key"
      : response.status === 403 || code === "FORBIDDEN"
        ? "access"
        : "failed",
    `linear returned ${response.status}: ${body.errors?.[0]?.message ?? "no data"}`,
  );
}

/** Checks a key and tells whose it is. */
export async function whoOwns({ target, key }: Access): Promise<string> {
  if (target === "github") {
    const user = (await (await github(key, "/user")).json()) as { login: string };
    return user.login;
  }
  const { viewer, organization } = await linear<{
    viewer: { name: string };
    organization: { name: string };
  }>(key, "query { viewer { name } organization { name } }");
  return `${viewer.name} (${organization.name})`;
}

interface Repo {
  full_name: string;
  has_issues: boolean;
  archived: boolean;
}

export async function listDestinations({ target, key }: Access): Promise<Destination[]> {
  if (target === "linear") {
    const teams: Destination[] = [];
    let after: string | null = null;
    do {
      const page: {
        teams: {
          nodes: { id: string; name: string; key: string }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      } = await linear(
        key,
        "query($after: String) { teams(first: 100, after: $after) { nodes { id name key } pageInfo { hasNextPage endCursor } } }",
        { after },
      );
      teams.push(...page.teams.nodes.map((t) => ({ id: t.id, label: `${t.name} (${t.key})` })));
      after = page.teams.pageInfo.hasNextPage ? page.teams.pageInfo.endCursor : null;
    } while (after);
    return teams;
  }
  const repos: Destination[] = [];
  for (let page = 1; page <= 10; page++) {
    const response = await github(key, `/user/repos?per_page=100&sort=updated&page=${page}`);
    const list = (await response.json()) as Repo[];
    repos.push(
      ...list
        .filter((repo) => repo.has_issues && !repo.archived)
        .map((repo) => ({ id: repo.full_name, label: repo.full_name })),
    );
    if (list.length < 100) break;
  }
  return repos;
}

/** Optional Linear field values passed on create; omitted when unset. */
export interface LinearFieldOptions {
  priority?: number;
  projectId?: string;
  labelIds?: string[];
  assigneeId?: string;
  stateId?: string;
}

/** Hidden in the GitHub text, so a send whose answer got lost can be found again. */
const githubMarker = (exportId: string) => `<!-- snag:${exportId} -->`;

export async function createInTracker(
  { target, key }: Access,
  destination: string,
  exportId: string,
  issue: Issue,
  body: string,
  fields?: LinearFieldOptions,
): Promise<Sent> {
  if (target === "github") {
    const response = await github(key, `/repos/${destination}/issues`, {
      method: "POST",
      body: JSON.stringify({ title: issue.title, body: `${body}\n\n${githubMarker(exportId)}` }),
    });
    const created = (await response.json()) as { number: number; html_url: string };
    return { ref: `#${created.number}`, url: created.html_url };
  }
  // Linear accepts our own id, so the same send can never create a second issue.
  const input: Record<string, unknown> = {
    id: exportId,
    teamId: destination,
    title: issue.title,
    description: body,
    priority: fields?.priority ?? severityPriority(issue.severity),
  };
  if (fields?.projectId) input["projectId"] = fields.projectId;
  if (fields?.labelIds?.length) input["labelIds"] = fields.labelIds;
  if (fields?.assigneeId) input["assigneeId"] = fields.assigneeId;
  if (fields?.stateId) input["stateId"] = fields.stateId;
  const result = await linear<{ issueCreate: { issue: { identifier: string; url: string } } }>(
    key,
    "mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { identifier url } } }",
    { input },
  );
  return { ref: result.issueCreate.issue.identifier, url: result.issueCreate.issue.url };
}

const METADATA_TTL_MS = 60_000;
const metadataCache = new Map<string, { at: number; metadata: LinearTeamMetadata }>();

/** Forgets all cached Linear team metadata (tests, disconnect). */
export function resetLinearMetadataCache(): void {
  metadataCache.clear();
}

interface LinearTeamPage {
  team: {
    id: string;
    name: string;
    projects: { nodes: { id: string; name: string }[] };
    members: { nodes: { id: string; name: string | null; displayName: string | null }[] };
    states: { nodes: { id: string; name: string; type: string }[] };
  } | null;
  issueLabels: {
    nodes: {
      id: string;
      name: string;
      color: string | null;
      isGroup: boolean;
      team: { id: string } | null;
    }[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

const LINEAR_TEAM_QUERY = `query($teamId: String!, $after: String) {
  team(id: $teamId) {
    id
    name
    projects(first: 100) { nodes { id name } }
    members(first: 100) { nodes { id name displayName } }
    states(first: 100) { nodes { id name type } }
  }
  issueLabels(first: 250, after: $after) {
    nodes { id name color isGroup team { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Fresh team metadata for validating fields right before a send. */
export async function fetchLinearTeamMetadata(
  { target, key }: Access,
  teamId: string,
): Promise<LinearTeamMetadata> {
  if (target !== "linear") {
    throw new TrackerError("failed", "Linear metadata needs a Linear connection");
  }
  let team: LinearTeamPage["team"] = null;
  const labels: LinearLabel[] = [];
  let after: string | null = null;
  for (let page = 0; page < 10; page++) {
    const result: LinearTeamPage = await linear<LinearTeamPage>(key, LINEAR_TEAM_QUERY, {
      teamId,
      after,
    });
    if (page === 0) {
      team = result.team;
      if (!team) throw new TrackerError("access", `Linear team ${teamId} was not found`);
    }
    for (const label of result.issueLabels.nodes) {
      if (label.isGroup) continue;
      if (label.team && label.team.id !== teamId) continue;
      labels.push({
        id: label.id,
        name: label.name,
        ...(label.color ? { color: label.color } : {}),
      });
    }
    const info: LinearTeamPage["issueLabels"]["pageInfo"] = result.issueLabels.pageInfo;
    if (!info.hasNextPage || !info.endCursor) break;
    after = info.endCursor;
  }
  if (!team) throw new TrackerError("access", `Linear team ${teamId} was not found`);
  return {
    teamId: team.id,
    teamName: team.name,
    projects: team.projects.nodes.map((project) => ({ id: project.id, name: project.name })),
    labels,
    members: team.members.nodes.map((member) => ({
      id: member.id,
      name: member.name?.trim() || member.displayName?.trim() || member.id,
    })),
    states: team.states.nodes.map((state) => ({
      id: state.id,
      name: state.name,
      type: state.type,
    })),
  };
}

/** Short-lived metadata cache for the UI and AI suggestions, keyed by user and team. */
export async function getCachedLinearTeamMetadata(
  userId: string,
  access: Access,
  teamId: string,
): Promise<LinearTeamMetadata> {
  const cacheKey = `${userId}:${teamId}`;
  const hit = metadataCache.get(cacheKey);
  if (hit && Date.now() - hit.at < METADATA_TTL_MS) return hit.metadata;
  const metadata = await fetchLinearTeamMetadata(access, teamId);
  metadataCache.set(cacheKey, { at: Date.now(), metadata });
  return metadata;
}

/** Looks for an issue created by an earlier attempt whose answer never arrived. */
export async function findInTracker(
  { target, key }: Access,
  destination: string,
  exportId: string,
  since: string,
): Promise<Sent | null> {
  if (target === "linear") {
    const result = await linear<{ issues: { nodes: { identifier: string; url: string }[] } }>(
      key,
      "query($id: ID!) { issues(filter: { id: { eq: $id } }, first: 1) { nodes { identifier url } } }",
      { id: exportId },
    );
    const found = result.issues.nodes[0];
    return found ? { ref: found.identifier, url: found.url } : null;
  }
  for (let page = 1; page <= 10; page++) {
    const response = await github(
      key,
      `/repos/${destination}/issues?state=all&per_page=100&page=${page}&since=${encodeURIComponent(since)}`,
    );
    const list = (await response.json()) as { number: number; html_url: string; body?: string }[];
    const found = list.find((item) => item.body?.includes(githubMarker(exportId)));
    if (found) return { ref: `#${found.number}`, url: found.html_url };
    if (list.length < 100) break;
  }
  return null;
}
