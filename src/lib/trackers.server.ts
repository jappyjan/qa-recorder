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
/** Safety cap for each Linear connection: 50 pages keeps a looping API from hanging a request. */
export const MAX_LINEAR_METADATA_PAGES = 50;
const metadataCache = new Map<
  string,
  { userId: string; at: number; metadata: LinearTeamMetadata }
>();

const metadataCacheKey = (userId: string, teamId: string) => JSON.stringify([userId, teamId]);

/** Forgets all cached Linear team metadata (tests). */
export function resetLinearMetadataCache(): void {
  metadataCache.clear();
}

/** Forgets one user's cached metadata (connect, replace key, disconnect, settings save). */
export function clearCachedLinearMetadata(userId: string): void {
  for (const [key, entry] of metadataCache) {
    if (entry.userId === userId) metadataCache.delete(key);
  }
}

interface LinearPageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface LinearConnection<T> {
  nodes: T[];
  pageInfo: LinearPageInfo;
}

interface LinearProjectNode {
  id: string;
  name: string;
}

interface LinearMemberNode {
  id: string;
  name: string | null;
  displayName: string | null;
}

interface LinearStateNode {
  id: string;
  name: string;
  type: string;
}

interface LinearLabelNode {
  id: string;
  name: string;
  color: string | null;
  isGroup: boolean;
  team: { id: string } | null;
}

const LINEAR_TEAM_QUERY = `query($teamId: String!) { team(id: $teamId) { id name } }`;
const LINEAR_PROJECTS_QUERY = `query($teamId: String!, $after: String) {
  team(id: $teamId) {
    projects(first: 100, after: $after) { nodes { id name } pageInfo { hasNextPage endCursor } }
  }
}`;
const LINEAR_MEMBERS_QUERY = `query($teamId: String!, $after: String) {
  team(id: $teamId) {
    members(first: 100, after: $after) { nodes { id name displayName } pageInfo { hasNextPage endCursor } }
  }
}`;
const LINEAR_STATES_QUERY = `query($teamId: String!, $after: String) {
  team(id: $teamId) {
    states(first: 100, after: $after) { nodes { id name type } pageInfo { hasNextPage endCursor } }
  }
}`;
const LINEAR_LABELS_QUERY = `query($after: String) {
  issueLabels(first: 250, after: $after) {
    nodes { id name color isGroup team { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** Follows a connection's cursors until the end, stopping on a cap or a repeated cursor. */
async function collectLinearPages<T>(
  label: string,
  load: (after: string | null) => Promise<LinearConnection<T>>,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  for (let page = 0; page < MAX_LINEAR_METADATA_PAGES; page++) {
    const connection = await load(after);
    const info = connection.pageInfo;
    const nextCursor = info.hasNextPage && info.endCursor ? info.endCursor : null;
    if (nextCursor !== null && (nextCursor === after || seen.has(nextCursor))) {
      console.error(`linear ${label} pagination repeated cursor ${nextCursor}; stopping`);
      return items;
    }
    items.push(...connection.nodes);
    if (nextCursor === null) return items;
    seen.add(nextCursor);
    after = nextCursor;
  }
  console.error(`linear ${label} pagination reached ${MAX_LINEAR_METADATA_PAGES} pages; stopping`);
  return items;
}

/** Fresh team metadata for validating fields right before a send. */
export async function fetchLinearTeamMetadata(
  { target, key }: Access,
  teamId: string,
): Promise<LinearTeamMetadata> {
  if (target !== "linear") {
    throw new TrackerError("failed", "Linear metadata needs a Linear connection");
  }
  const identity: { team: { id: string; name: string } | null } = await linear(
    key,
    LINEAR_TEAM_QUERY,
    { teamId },
  );
  const team = identity.team;
  if (!team) throw new TrackerError("access", `Linear team ${teamId} was not found`);

  const projectNodes = await collectLinearPages<LinearProjectNode>("projects", async (after) => {
    const data: { team: { projects: LinearConnection<LinearProjectNode> } | null } = await linear(
      key,
      LINEAR_PROJECTS_QUERY,
      { teamId, after },
    );
    if (!data.team) throw new TrackerError("access", `Linear team ${teamId} was not found`);
    return data.team.projects;
  });

  const memberNodes = await collectLinearPages<LinearMemberNode>("members", async (after) => {
    const data: { team: { members: LinearConnection<LinearMemberNode> } | null } = await linear(
      key,
      LINEAR_MEMBERS_QUERY,
      { teamId, after },
    );
    if (!data.team) throw new TrackerError("access", `Linear team ${teamId} was not found`);
    return data.team.members;
  });

  const stateNodes = await collectLinearPages<LinearStateNode>("states", async (after) => {
    const data: { team: { states: LinearConnection<LinearStateNode> } | null } = await linear(
      key,
      LINEAR_STATES_QUERY,
      { teamId, after },
    );
    if (!data.team) throw new TrackerError("access", `Linear team ${teamId} was not found`);
    return data.team.states;
  });

  const labelNodes = await collectLinearPages<LinearLabelNode>("labels", async (after) => {
    const data: { issueLabels: LinearConnection<LinearLabelNode> } = await linear(
      key,
      LINEAR_LABELS_QUERY,
      { after },
    );
    return data.issueLabels;
  });
  const labels: LinearLabel[] = [];
  for (const label of labelNodes) {
    if (label.isGroup) continue;
    if (label.team && label.team.id !== teamId) continue;
    labels.push({
      id: label.id,
      name: label.name,
      ...(label.color ? { color: label.color } : {}),
    });
  }

  return {
    teamId: team.id,
    teamName: team.name,
    projects: projectNodes.map((project) => ({ id: project.id, name: project.name })),
    labels,
    members: memberNodes.map((member) => ({
      id: member.id,
      name: member.name?.trim() || member.displayName?.trim() || member.id,
    })),
    states: stateNodes.map((state) => ({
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
  const cacheKey = metadataCacheKey(userId, teamId);
  const hit = metadataCache.get(cacheKey);
  if (hit && Date.now() - hit.at < METADATA_TTL_MS) return hit.metadata;
  const metadata = await fetchLinearTeamMetadata(access, teamId);
  metadataCache.set(cacheKey, { userId, at: Date.now(), metadata });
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
