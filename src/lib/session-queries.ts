import { queryOptions } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import type { Database } from "@/integrations/supabase/types";
import type { FullIssue } from "./domain";

const PAGE = 500;

type ChildTable =
  "issues" | "issue_sightings" | "questions" | "markers" | "transcript_segments" | "media_files";
type Row<T extends ChildTable> = Database["public"]["Tables"][T]["Row"];

/** Reads every row of a session, page by page. */
async function readAll<T extends ChildTable>(
  table: T,
  sessionId: string,
  order: string,
): Promise<Row<T>[]> {
  const rows: Row<T>[] = [];
  for (;;) {
    const { data, error } = await supabase
      .from(table as "issues")
      .select()
      .eq("session_id", sessionId)
      .order(order)
      .order("id")
      .range(rows.length, rows.length + PAGE - 1);
    if (error) throw error;
    if (data.length === 0) return rows;
    rows.push(...(data as unknown as Row<T>[]));
  }
}

export const SESSIONS_PER_PAGE = 30;

export const sessionsQuery = (page: number) =>
  queryOptions({
    queryKey: ["sessions", page],
    queryFn: async () => {
      const from = (page - 1) * SESSIONS_PER_PAGE;
      const { data, error, count } = await supabase
        .from("sessions")
        .select("id, title, status, duration_ms, created_at, issues(count)", { count: "exact" })
        .eq("issues.status", "open")
        .order("created_at", { ascending: false })
        .order("id")
        .range(from, from + SESSIONS_PER_PAGE - 1);
      if (error) throw error;
      return { sessions: data, total: count ?? 0 };
    },
  });

export const sessionQuery = (sessionId: string) =>
  queryOptions({
    queryKey: ["session", sessionId],
    queryFn: async () => {
      const { data: session, error } = await supabase
        .from("sessions")
        .select()
        .eq("id", sessionId)
        .maybeSingle();
      if (error) throw error;
      if (!session) return null;
      const [issues, sightings, questions, markers, transcript, media] = await Promise.all([
        readAll("issues", sessionId, "at_ms"),
        readAll("issue_sightings", sessionId, "at_ms"),
        readAll("questions", sessionId, "at_ms"),
        readAll("markers", sessionId, "at_ms"),
        readAll("transcript_segments", sessionId, "start_ms"),
        readAll("media_files", sessionId, "created_at"),
      ]);
      const { data: exports, error: exportError } = await supabase
        .from("issue_exports")
        .select("*, issues!inner(session_id)")
        .eq("issues.session_id", sessionId)
        .limit(1000);
      if (exportError) throw exportError;
      const fullIssues: FullIssue[] = issues.map((issue) => ({
        ...issue,
        sightings: sightings.filter((sighting) => sighting.issue_id === issue.id),
      }));
      return { session, issues: fullIssues, questions, markers, transcript, media, exports };
    },
  });

export type SessionBundle = NonNullable<
  Awaited<ReturnType<NonNullable<ReturnType<typeof sessionQuery>["queryFn"]>>>
>;
