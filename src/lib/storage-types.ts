export const FOLDERS = ["parts", "media", "shots"] as const;
export type Folder = (typeof FOLDERS)[number];
