import { queryOptions } from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";

export const TARGETS = ["github", "linear"] as const;
export type Target = (typeof TARGETS)[number];

export interface Destination {
  id: string;
  label: string;
}

/** Why a tracker didn't do what was asked: a wrong key, a missing permission or anything else. */
export type TrackerProblem = "key" | "access" | "failed";

export const TRACKERS: Record<Target, { service: string; place: string }> = {
  github: { service: "GitHub", place: "repository" },
  linear: { service: "Linear", place: "team" },
};

export const trackersQuery = queryOptions({
  queryKey: ["trackers"],
  queryFn: async () => {
    const { data, error } = await supabase
      .from("tracker_connections")
      .select("target, account, default_destination, default_destination_label");
    if (error) throw error;
    return data;
  },
});
