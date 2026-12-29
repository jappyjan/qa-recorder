import { queryOptions } from "@tanstack/react-query";
import type { SessionBundle } from "./domain";
import { getSessionBundleFn, getSessions } from "./session.functions";

export const SESSIONS_PER_PAGE = 30;
export type { SessionBundle };

export const sessionsQuery = (page: number) =>
  queryOptions({
    queryKey: ["sessions", page],
    queryFn: () => getSessions({ data: { page, perPage: SESSIONS_PER_PAGE } }),
  });

export const sessionQuery = (sessionId: string) =>
  queryOptions({
    queryKey: ["session", sessionId],
    queryFn: () => getSessionBundleFn({ data: { sessionId } }),
  });
