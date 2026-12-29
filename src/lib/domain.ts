import type { Database } from "@/integrations/supabase/types";

type Tables = Database["public"]["Tables"];
export type Session = Tables["sessions"]["Row"];
export type Issue = Tables["issues"]["Row"];
export type Sighting = Tables["issue_sightings"]["Row"];
export type Question = Tables["questions"]["Row"];
export type Marker = Tables["markers"]["Row"];
export type Segment = Tables["transcript_segments"]["Row"];
export type MediaFile = Tables["media_files"]["Row"];
export type IssueExport = Tables["issue_exports"]["Row"];

/** An issue with every further moment at which it was mentioned or seen. */
export type FullIssue = Issue & { sightings: Sighting[] };

export const BUCKET = "recordings";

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
