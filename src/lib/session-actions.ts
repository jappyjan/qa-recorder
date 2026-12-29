import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { SEVERITIES, type Issue, type Sighting } from "./domain";

type Client = SupabaseClient<Database>;
export type NewSighting = Database["public"]["Tables"]["issue_sightings"]["Insert"];

export async function addSightings(client: Client, sightings: NewSighting[]): Promise<void> {
  const { error } = await client.from("issue_sightings").insert(sightings);
  if (error) throw error;
}

/** Undoes a wrong combination: the moment leaves its issue and becomes one of its own. */
export async function separateSighting(
  client: Client,
  sighting: Sighting,
  from: Issue,
): Promise<void> {
  const [firstLine = "", ...rest] = (sighting.note || sighting.quote).split("\n");
  const { data: created, error } = await client
    .from("issues")
    .insert({
      session_id: sighting.session_id,
      title: firstLine.slice(0, 200) || from.title,
      description: rest.join("\n").trim(),
      type: from.type,
      severity: from.severity,
      source: sighting.source,
      at_ms: sighting.at_ms,
      quote: sighting.quote,
      region: sighting.region,
      screenshot_path: sighting.screenshot_path,
    })
    .select("id")
    .single();
  if (error) throw error;
  const removed = await client.from("issue_sightings").delete().eq("id", sighting.id);
  if (removed.error) {
    await client.from("issues").delete().eq("id", created.id);
    throw removed.error;
  }
}

export function highestSeverity(severities: string[]): string {
  return SEVERITIES.find((severity) => severities.includes(severity)) ?? "medium";
}

/** Turns several issues into one that keeps every moment, remark and screenshot. */
export async function mergeIssues(client: Client, keep: Issue, dropped: Issue[]): Promise<void> {
  const ids = dropped.map((issue) => issue.id);
  await addSightings(
    client,
    dropped.map((issue) => ({
      session_id: issue.session_id,
      issue_id: keep.id,
      source: issue.source,
      at_ms: issue.at_ms,
      quote: issue.quote,
      note: [issue.title, issue.description].filter(Boolean).join("\n"),
      region: issue.region,
      screenshot_path: issue.screenshot_path,
    })),
  );
  const moved = await client
    .from("issue_sightings")
    .update({ issue_id: keep.id })
    .in("issue_id", ids);
  if (moved.error) throw moved.error;
  const kept = await client
    .from("issues")
    .update({
      severity: highestSeverity([keep, ...dropped].map((issue) => issue.severity)),
      notes: [keep, ...dropped]
        .map((issue) => issue.notes)
        .filter(Boolean)
        .join("\n\n"),
    })
    .eq("id", keep.id);
  if (kept.error) throw kept.error;
  const { error } = await client
    .from("issues")
    .update({ status: "merged", merged_into: keep.id })
    .in("id", ids);
  if (error) throw error;
}
