/** Row shapes used by the app's own Postgres schema (see lib/migrations.server.ts). */

import type { LinearSettings } from "./linear-fields";

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export interface Session {
  id: string;
  user_id: string;
  title: string;
  brief: string;
  language: string;
  status: "recording" | "processing" | "ready";
  surface: string | null;
  duration_ms: number;
  summary: string | null;
  ai_checks: number;
  ai_input_tokens: number;
  ai_output_tokens: number;
  ai_speech_ms: number;
  ai_cost_usd: number;
  /** Opt-in (default off): allow bounded, redacted log excerpts in AI checks and summaries. */
  logs_ai_enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface Issue {
  id: string;
  session_id: string;
  title: string;
  description: string;
  steps: string;
  expected: string;
  actual: string;
  notes: string;
  type: string;
  severity: string;
  source: "user" | "speech" | "picture";
  status: "open" | "dismissed" | "merged";
  merged_into: string | null;
  confidence: number | null;
  at_ms: number;
  region: Json | null;
  screenshot_path: string | null;
  quote: string;
  created_at: string;
  updated_at: string;
}

export interface Sighting {
  id: string;
  session_id: string;
  issue_id: string;
  source: "user" | "speech" | "picture";
  at_ms: number;
  quote: string;
  note: string;
  region: Json | null;
  screenshot_path: string | null;
  created_at: string;
}

export interface Question {
  id: string;
  session_id: string;
  question: string;
  candidate: Json;
  at_ms: number;
  region: Json | null;
  screenshot_path: string | null;
  status: "open" | "skipped" | "yes" | "no";
  answer: string;
  issue_id: string | null;
  answered_by: "user" | "voice" | "ai";
  issue_created: boolean;
  created_at: string;
}

export interface Marker {
  id: string;
  session_id: string;
  at_ms: number;
  note: string;
  created_at: string;
}

export interface Segment {
  id: string;
  session_id: string;
  start_ms: number;
  end_ms: number;
  text: string;
  created_at: string;
}

export interface MediaFile {
  id: string;
  session_id: string;
  track: string;
  kind: "video" | "audio";
  label: string;
  path: string;
  mime_type: string;
  size_bytes: number;
  duration_ms: number;
  created_at: string;
}

export interface IssueExport {
  id: string;
  issue_id: string;
  target: "github" | "linear";
  destination: string;
  destination_label: string;
  status: "sending" | "sent" | "failed";
  external_ref: string | null;
  url: string | null;
  error: string | null;
  attempted_at: string;
  created_at: string;
}

export interface TrackerConnection {
  user_id: string;
  target: "github" | "linear";
  encrypted_key: string;
  account: string;
  default_destination: string | null;
  default_destination_label: string | null;
  linear_settings: LinearSettings;
  created_at: string;
  updated_at: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  status: Session["status"];
  duration_ms: number;
  created_at: string;
  open_issues: number;
}

/** An issue with every further moment at which it was mentioned or seen. */
export type FullIssue = Issue & { sightings: Sighting[] };

export const ISSUE_TYPES = [
  "visual",
  "functional",
  "content",
  "performance",
  "sound",
  "frustration",
  "suggestion",
  "other",
] as const;
export type IssueType = (typeof ISSUE_TYPES)[number];

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const SOURCE_LABELS: Record<string, string> = {
  user: "Added by you",
  speech: "From what you said",
  picture: "Spotted by AI",
};

/** Position on the picture, as fractions of its width and height. */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function parseRegion(value: unknown): Region | null {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object"
      ? ["x", "y", "w", "h"].map((key) => (value as Record<string, unknown>)[key])
      : [];
  const [x, y, w, h] = list.map(Number);
  if (x === undefined || y === undefined || w === undefined || h === undefined) return null;
  if (![x, y, w, h].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) return null;
  const width = Math.min(w, 1 - x);
  const height = Math.min(h, 1 - y);
  if (width < 0.005 || height < 0.005) return null;
  return { x, y, w: width, h: height };
}

export function formatTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes).padStart(2, "0")}:${seconds}`;
}

export function formatSize(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

export function fileSlug(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 60) || "session"
  );
}

/** Languages DeepSeek can transcribe; `speaks` marks those it can also read aloud. */
export const LANGUAGES = [
  { code: "en", name: "English", speaks: true },
  { code: "ar", name: "Arabic", speaks: true },
  { code: "yue", name: "Cantonese", speaks: true },
  { code: "zh", name: "Chinese", speaks: true },
  { code: "fil", name: "Filipino", speaks: false },
  { code: "fr", name: "French", speaks: false },
  { code: "de", name: "German", speaks: false },
  { code: "hi", name: "Hindi", speaks: false },
  { code: "hu", name: "Hungarian", speaks: false },
  { code: "id", name: "Indonesian", speaks: true },
  { code: "it", name: "Italian", speaks: false },
  { code: "ja", name: "Japanese", speaks: true },
  { code: "ko", name: "Korean", speaks: true },
  { code: "ms", name: "Malay", speaks: true },
  { code: "pl", name: "Polish", speaks: false },
  { code: "pt", name: "Portuguese", speaks: false },
  { code: "ru", name: "Russian", speaks: false },
  { code: "es", name: "Spanish", speaks: false },
  { code: "th", name: "Thai", speaks: true },
  { code: "tr", name: "Turkish", speaks: false },
  { code: "vi", name: "Vietnamese", speaks: true },
] as const;
/** Spoken language DeepSeek cannot transcribe, Dutch included. */
export const OTHER_LANGUAGE = "other";

export function languageName(code: string): string {
  return LANGUAGES.find((language) => language.code === code)?.name ?? "English";
}

export interface SessionBundle {
  session: Session;
  issues: FullIssue[];
  questions: Question[];
  markers: Marker[];
  transcript: Segment[];
  media: MediaFile[];
  exports: IssueExport[];
}

export interface TrackerSummary {
  target: "github" | "linear";
  account: string;
  default_destination: string | null;
  default_destination_label: string | null;
  linear_settings: LinearSettings;
}
