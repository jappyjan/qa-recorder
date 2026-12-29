import { queryOptions } from "@tanstack/react-query";
import { getTrackers } from "./trackers.functions";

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
  queryFn: () => getTrackers(),
});
